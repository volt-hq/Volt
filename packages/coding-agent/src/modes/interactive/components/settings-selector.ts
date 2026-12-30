import type { ThinkingLevel } from "@hansjm10/volt-agent-core";
import type { Transport } from "@hansjm10/volt-ai";
import {
	Container,
	createRenderFrame,
	getCapabilities,
	type InlineButton,
	type RenderFrame,
	type ScrollViewScrollbar,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	type SettingItem,
	SettingsList,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
} from "@hansjm10/volt-tui";
import { formatHttpIdleTimeoutMs, HTTP_IDLE_TIMEOUT_CHOICES } from "../../../core/http-dispatcher.ts";
import { PERSONALITIES, type Personality } from "../../../core/personality.ts";
import type {
	DefaultProjectTrust,
	FullscreenExitOutput,
	PromptCacheKeepAliveConfig,
	TuiMode,
	TurnDoneAlert,
	WarningSettings,
} from "../../../core/settings-manager.ts";
import { getCurrentThemeName, getSelectListTheme, getSettingsListTheme, theme } from "../../../core/theme/runtime.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyDisplayText, pillButton, pillHoverStyle } from "./keybinding-hints.ts";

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

function contextWarningChoices(warnings: WarningSettings): string[] {
	return [...new Set([...CONTEXT_WARNING_TOKEN_PRESETS, warnings.contextTokens ?? 350_000])]
		.sort((a, b) => a - b)
		.map(formatContextWarningTokens);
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
	imageWidthCells: number;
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

/** Host changes return the intent to await; display changes write synchronously to the TUI's manager. */
type SettingChange<T> = (value: T) => void | Promise<void>;

export interface SettingsEdit {
	list: "main" | "warnings";
	id: string;
	label: string;
	requested: string;
	write(): void | Promise<void>;
	read(config: SettingsConfig): string;
	settleWrite(saved: boolean): void;
	finish(effective: string | undefined, feedback: string | undefined, snapshot?: SettingsConfig): void;
}

export interface SettingsCallbacks {
	/** Check before the list advances a choice, including in an open submenu. */
	allowInput?: (data: string) => boolean;
	requestRender?: () => void;
	onEdit: (edit: SettingsEdit) => void;
	onAutoCompactChange: SettingChange<boolean>;
	onCompactionThresholdChange: SettingChange<number>;
	onPersonalityChange: SettingChange<Personality>;
	onShowImagesChange: (enabled: boolean) => void;
	onImageWidthCellsChange: (width: number) => void;
	onAutoResizeImagesChange: SettingChange<boolean>;
	onBlockImagesChange: SettingChange<boolean>;
	onEnableSkillCommandsChange: (enabled: boolean) => void;
	onSteeringModeChange: SettingChange<SettingsConfig["steeringMode"]>;
	onFollowUpModeChange: SettingChange<SettingsConfig["followUpMode"]>;
	onTransportChange: SettingChange<Transport>;
	onHttpIdleTimeoutMsChange: SettingChange<number>;
	onThinkingLevelChange: SettingChange<ThinkingLevel>;
	onReviewModelChange: SettingChange<string | undefined>;
	onThemeChange: (theme: string) => void;
	onThemePreview?: (theme: string) => void;
	onHideThinkingBlockChange: (hidden: boolean) => void;
	onCollapseChangelogChange: (collapsed: boolean) => void;
	onEnableInstallTelemetryChange: SettingChange<boolean>;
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
	onPromptCacheKeepAliveChange?: SettingChange<"off" | number>;
	onTuiModeChange: (mode: TuiMode) => void;
	onFullscreenExitOutputChange: (output: FullscreenExitOutput) => void;
	onFullscreenScrollbarChange: (mode: ScrollViewScrollbar) => void;
	onCollapseFinishedTurnsChange: (collapse: boolean) => void;
	onWarningsChange: SettingChange<WarningSettings>;
	onCancel: () => void;
}

interface Setting extends Omit<SettingItem, "currentValue"> {
	read(config: SettingsConfig): string;
	write?: SettingChange<string>;
}

/** Keep the same items (including their filter and submenu references) throughout an opening. */
function settingsList(
	settings: Setting[],
	config: SettingsConfig,
	maxVisible: number,
	onEdit: SettingsCallbacks["onEdit"],
	onCancel: () => void,
	kind: SettingsEdit["list"],
	requestRender?: () => void,
): SettingsList {
	let issued = 0;
	let lastWarningsReadback = 0;
	const items = settings.map((setting) => {
		const currentValue = setting.read(config);
		return {
			...setting,
			currentValue,
			effective: currentValue,
			hint: setting.description,
			issued: 0,
			accepted: { order: 0, value: currentValue },
			refused: false,
		};
	});
	const list = new SettingsList(
		items,
		maxVisible,
		getSettingsListTheme(),
		(id, requested) => {
			const item = items.find((row) => row.id === id);
			if (!item?.write) return;
			const { write, read, label } = item;
			const order = ++issued;
			item.issued = order;
			item.refused = false;
			// SettingsList has advanced the choice. Don't present it as effective before readback.
			item.currentValue = item.effective;
			item.description = `Checking ${label}…`;
			onEdit({
				list: kind,
				id,
				label,
				requested,
				read,
				write: () => write(requested),
				settleWrite(saved) {
					// A refused undo can arrive before the acknowledgement of the choice it tried to undo.
					if (saved && order > item.accepted.order) item.accepted = { order, value: requested };
					if (order === item.issued) item.refused = !saved;
					if (item.refused) {
						list.updateValue(id, item.accepted.value);
						item.currentValue = item.effective;
					}
				},
				finish(effective, feedback, snapshot) {
					item.description = feedback ?? item.hint;
					// Warnings writes replace both fields. Feedback and cycling still belong to each row.
					if (kind === "warnings") {
						if (order < lastWarningsReadback) return;
						lastWarningsReadback = order;
					}
					for (const row of kind === "warnings" ? items : [item]) {
						const value = row === item ? effective : snapshot && row.read(snapshot);
						// Until a row has its own edits, cycle and retry from the latest verified value.
						if (row.issued === 0 && snapshot && value !== undefined) {
							if (row.id === "context-tokens") row.values = contextWarningChoices(snapshot.warnings);
							list.updateValue(row.id, value);
							row.accepted.value = value;
						}
						row.effective = value ?? "unverified";
						row.currentValue = row.effective;
					}
				},
			});
		},
		onCancel,
		{ enableSearch: kind === "main", ...(requestRender ? { requestRender } : {}) },
	);
	if (kind === "warnings") {
		// A failed readback can mark the other row unverified before its first edit.
		for (const item of items) list.updateValue(item.id, item.currentValue);
	}
	return list;
}

function warningSettings(config: SettingsConfig, callbacks: SettingsCallbacks, onCancel: () => void): SettingsList {
	let pending: Promise<void> | undefined;
	const change = (patch: WarningSettings) => {
		const write = async () => callbacks.onWarningsChange(patch);
		const result = pending ? pending.then(write) : write();
		// Report a refusal to its row, but let the next write proceed.
		pending = result.catch(() => {});
		return result;
	};
	return settingsList(
		[
			{
				id: "anthropic-extra-usage",
				label: "Anthropic extra usage",
				description: "Warn when Anthropic subscription auth may use paid extra usage",
				read: ({ warnings }) => String(warnings.anthropicExtraUsage ?? true),
				write: (value) => change({ anthropicExtraUsage: value === "true" }),
				values: ["true", "false"],
			},
			{
				id: "context-tokens",
				label: "Context usage",
				description: "Warn in the footer at this context token count. The default is 350k.",
				read: ({ warnings }) => formatContextWarningTokens(warnings.contextTokens ?? 350_000),
				write: (value) => change({ contextTokens: parseContextWarningTokens(value) }),
				values: contextWarningChoices(config.warnings),
			},
		],
		config,
		2,
		callbacks.onEdit,
		onCancel,
		"warnings",
		callbacks.requestRender,
	);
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
		requestRender?: () => void,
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
		this.selectList = new SelectList(options, Math.min(options.length, 10), getSelectListTheme(), {
			...SETTINGS_SUBMENU_SELECT_LIST_LAYOUT,
			...(requestRender ? { requestRender } : {}),
		});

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

		// Hint + clickable Back pill
		this.addChild(new Spacer(1));
		this.addChild({
			invalidate() {},
			render: (width: number): RenderFrame => {
				const backPill = pillButton("Back", "Esc");
				const backWidth = visibleWidth(backPill);
				const buttons: InlineButton[] = [];
				if (backWidth >= width) {
					const truncated = truncateToWidth(backPill, width, "");
					const spanWidth = visibleWidth(truncated);
					if (spanWidth > 0) {
						buttons.push({ x: 0, y: 0, width: spanWidth, hoverStyle: pillHoverStyle, onPress: onCancel });
					}
					const frame = createRenderFrame([truncated]);
					return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
				}
				const rightMargin = width - backWidth >= 4 ? 2 : 0;
				const maxPrefix = Math.max(0, width - backWidth - rightMargin - 2);
				const prefixText = maxPrefix > 0 ? truncateToWidth("  Enter to select", maxPrefix, "…") : "";
				const prefixWidth = visibleWidth(prefixText);
				const gap = Math.max(prefixWidth > 0 ? 2 : 0, width - prefixWidth - backWidth - rightMargin);
				const backX = prefixWidth + gap;
				const line = `${prefixText ? theme.fg("dim", prefixText) : ""}${" ".repeat(gap)}${backPill}`;
				if (backX < width && backWidth > 0) {
					buttons.push({
						x: backX,
						y: 0,
						width: Math.min(backWidth, width - backX),
						hoverStyle: pillHoverStyle,
						onPress: onCancel,
					});
				}
				return withInlineButtons(createRenderFrame([line]), buttons);
			},
		});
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
	readonly handleInput: (data: string) => void;
	private themeBeforePreview: string | undefined;

	/** A later theme change owns the display, even if it chose the same theme as the preview. */
	releaseThemePreview(): string | undefined {
		const restore = this.themeBeforePreview;
		this.themeBeforePreview = undefined;
		return restore;
	}

	constructor(config: SettingsConfig, callbacks: SettingsCallbacks, terminalRows: number = 24) {
		super();

		const supportsImages = getCapabilities().images;
		const followUpKey = keyDisplayText("app.message.followUp");
		let warnings: SettingsList | undefined;

		const items: Setting[] = [
			{
				id: "autocompact",
				label: "Auto-compact",
				description: "Automatically compact context when it gets too large",
				read: (settings) => String(settings.autoCompact),
				write: (value) => callbacks.onAutoCompactChange(value === "true"),
				values: ["true", "false"],
			},
			{
				id: "personality",
				label: "Personality",
				description: "Communication style for Volt's built-in system prompt",
				read: (settings) => settings.personality,
				write: (value) => callbacks.onPersonalityChange(value as Personality),
				values: [...PERSONALITIES],
			},
			{
				id: "steering-mode",
				label: "Steering mode",
				description:
					"Enter while streaming queues steering messages. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.",
				read: (settings) => settings.steeringMode,
				write: (value) => callbacks.onSteeringModeChange(value as SettingsConfig["steeringMode"]),
				values: ["one-at-a-time", "all"],
			},
			{
				id: "follow-up-mode",
				label: "Follow-up mode",
				description: `${followUpKey} queues follow-up messages until agent stops. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.`,
				read: (settings) => settings.followUpMode,
				write: (value) => callbacks.onFollowUpModeChange(value as SettingsConfig["followUpMode"]),
				values: ["one-at-a-time", "all"],
			},
			{
				id: "transport",
				label: "Transport",
				description: "Preferred transport for providers that support multiple transports",
				read: (settings) => settings.transport,
				write: (value) => callbacks.onTransportChange(value as Transport),
				values: ["sse", "websocket", "websocket-cached", "auto"],
			},
			{
				id: "http-idle-timeout",
				label: "HTTP idle timeout",
				description:
					"Maximum idle gap while waiting for HTTP headers or body chunks. Disable for local models that pause longer than five minutes.",
				read: (settings) => formatHttpIdleTimeoutMs(settings.httpIdleTimeoutMs),
				write: (value) => {
					const choice = HTTP_IDLE_TIMEOUT_CHOICES.find((item) => item.label === value);
					if (choice) return callbacks.onHttpIdleTimeoutMsChange(choice.timeoutMs);
				},
				values: HTTP_IDLE_TIMEOUT_CHOICES.map((choice) => choice.label),
			},
			{
				id: "hide-thinking",
				label: "Hide thinking",
				description: "Hide thinking blocks in assistant responses",
				read: (settings) => String(settings.hideThinkingBlock),
				write: (value) => callbacks.onHideThinkingBlockChange(value === "true"),
				values: ["true", "false"],
			},
			{
				id: "collapse-changelog",
				label: "Collapse changelog",
				description: "Show condensed changelog after updates",
				read: (settings) => String(settings.collapseChangelog),
				write: (value) => callbacks.onCollapseChangelogChange(value === "true"),
				values: ["true", "false"],
			},
			{
				id: "quiet-startup",
				label: "Quiet startup",
				description: "Disable verbose printing at startup",
				read: (settings) => String(settings.quietStartup),
				write: (value) => callbacks.onQuietStartupChange(value === "true"),
				values: ["true", "false"],
			},
			{
				id: "install-telemetry",
				label: "Install telemetry",
				description: "Send an anonymous version/update ping after changelog-detected updates",
				read: (settings) => String(settings.enableInstallTelemetry),
				write: (value) => callbacks.onEnableInstallTelemetryChange(value === "true"),
				values: ["true", "false"],
			},
			{
				id: "default-project-trust",
				label: "Default project trust",
				description: "Fallback behavior when no extension or saved trust decision decides project trust",
				read: (settings) => DEFAULT_PROJECT_TRUST_LABELS[settings.defaultProjectTrust],
				write: (value) => {
					const trust = DEFAULT_PROJECT_TRUST_BY_LABEL.get(value);
					if (trust) callbacks.onDefaultProjectTrustChange(trust);
				},
				values: Object.values(DEFAULT_PROJECT_TRUST_LABELS),
			},
			{
				id: "double-escape-action",
				label: "Double-escape action",
				description: "Action when pressing Escape twice with empty editor",
				read: (settings) => settings.doubleEscapeAction,
				write: (value) => callbacks.onDoubleEscapeActionChange(value as SettingsConfig["doubleEscapeAction"]),
				values: ["tree", "fork", "none"],
			},
			{
				id: "tree-filter-mode",
				label: "Tree filter mode",
				description: "Default filter when opening /tree",
				read: (settings) => settings.treeFilterMode,
				write: (value) => callbacks.onTreeFilterModeChange(value as SettingsConfig["treeFilterMode"]),
				values: ["default", "no-tools", "user-only", "labeled-only", "all"],
			},
			{
				id: "warnings",
				label: "Warnings",
				description: "Enable or disable individual warnings",
				read: () => "configure",
				submenu: (_currentValue, done) => {
					warnings ??= warningSettings(config, callbacks, done);
					return warnings;
				},
			},
			{
				id: "thinking",
				label: "Thinking level",
				description: "Reasoning depth for thinking-capable models",
				read: (settings) => settings.thinkingLevel,
				write: (value) => callbacks.onThinkingLevelChange(value as ThinkingLevel),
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
						done,
						() => done(),
						undefined,
						callbacks.requestRender,
					),
			},
			{
				id: "review-model",
				label: "Review model",
				description: "Model used by /review (falls back to the session model)",
				read: (settings) => settings.reviewModel ?? SESSION_MODEL_LABEL,
				write: (value) => callbacks.onReviewModelChange(value === SESSION_MODEL_LABEL ? undefined : value),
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
						done,
						() => done(),
						undefined,
						callbacks.requestRender,
					),
			},
			{
				id: "tui-mode",
				label: "TUI mode",
				description: "Interface layout; regular uses native scrollback and fullscreen uses a fixed viewport",
				read: (settings) => settings.tuiMode,
				write: (value) => callbacks.onTuiModeChange(value as TuiMode),
				values: ["regular", "fullscreen"],
			},
			{
				id: "fullscreen-exit-output",
				label: "Fullscreen exit output",
				description: "Print the transcript or only a session resume hint when exiting fullscreen mode",
				read: (settings) => settings.fullscreenExitOutput,
				write: (value) => callbacks.onFullscreenExitOutputChange(value as FullscreenExitOutput),
				values: ["transcript", "resume-hint"],
			},
			{
				id: "fullscreen-scrollbar",
				label: "Fullscreen scrollbar",
				description: "Scrollbar behavior in fullscreen mode; has no effect in regular mode",
				read: (settings) => settings.fullscreenScrollbar,
				write: (value) => callbacks.onFullscreenScrollbarChange(value as ScrollViewScrollbar),
				values: ["auto", "always", "hidden"],
			},
			{
				id: "collapse-finished-turns",
				label: "Collapse finished turns",
				description:
					"Fold a finished turn's tool calls and thinking into one summary row in fullscreen mode and /transcript",
				read: (settings) => String(settings.collapseFinishedTurns),
				write: (value) => callbacks.onCollapseFinishedTurnsChange(value === "true"),
				values: ["true", "false"],
			},
			{
				id: "theme",
				label: "Theme",
				description: "Color theme for the interface",
				// A previous save can finish during a preview. The preview isn't the applied theme.
				read: (settings) => this.themeBeforePreview ?? settings.currentTheme,
				write: (value) => {
					this.releaseThemePreview();
					callbacks.onThemeChange(value);
				},
				submenu: (currentValue, done) => {
					const finish = (value?: string) => {
						done(value);
						// Only a synchronous write can take over the preview. A pending edit may never apply.
						const restore = this.releaseThemePreview();
						if (restore !== undefined) callbacks.onThemePreview?.(restore);
					};
					return new SelectSubmenu(
						"Theme",
						"Select color theme",
						config.availableThemes.map((t) => ({
							value: t,
							label: t,
						})),
						getCurrentThemeName() ?? currentValue,
						finish,
						() => finish(),
						(value) => {
							this.themeBeforePreview ??= getCurrentThemeName() ?? currentValue;
							callbacks.onThemePreview?.(value);
						},
						callbacks.requestRender,
					);
				},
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
				read: (settings) => formatCompactionThreshold(settings.compactionThresholdTokens),
				write: (value) =>
					callbacks.onCompactionThresholdChange(value === "default" ? 0 : parseContextWarningTokens(value)),
				values: thresholds.map(formatCompactionThreshold),
			});
		}

		// Only show image toggle if terminal supports it
		if (supportsImages) {
			// Insert after autocompact
			items.splice(1, 0, {
				id: "show-images",
				label: "Show images",
				description: "Render images inline in terminal",
				read: (settings) => String(settings.showImages),
				write: (value) => callbacks.onShowImagesChange(value === "true"),
				values: ["true", "false"],
			});
			items.splice(2, 0, {
				id: "image-width-cells",
				label: "Image width",
				description: "Preferred inline image width in terminal cells",
				read: (settings) => String(settings.imageWidthCells),
				write: (value) => callbacks.onImageWidthCellsChange(parseInt(value, 10)),
				values: ["60", "80", "120"],
			});
		}

		// Image auto-resize toggle (always available, affects both attached and read images)
		items.splice(supportsImages ? 3 : 1, 0, {
			id: "auto-resize-images",
			label: "Auto-resize images",
			description: "Resize large images to 2000x2000 max for better model compatibility",
			read: (settings) => String(settings.autoResizeImages),
			write: (value) => callbacks.onAutoResizeImagesChange(value === "true"),
			values: ["true", "false"],
		});

		// Block images toggle (always available, insert after auto-resize-images)
		const autoResizeIndex = items.findIndex((item) => item.id === "auto-resize-images");
		items.splice(autoResizeIndex + 1, 0, {
			id: "block-images",
			label: "Block images",
			description: "Prevent images from being sent to LLM providers",
			read: (settings) => String(settings.blockImages),
			write: (value) => callbacks.onBlockImagesChange(value === "true"),
			values: ["true", "false"],
		});

		// Skill commands toggle (insert after block-images)
		const blockImagesIndex = items.findIndex((item) => item.id === "block-images");
		items.splice(blockImagesIndex + 1, 0, {
			id: "skill-commands",
			label: "Skill commands",
			description: "Register skills as /skill:name commands",
			read: (settings) => String(settings.enableSkillCommands),
			write: (value) => callbacks.onEnableSkillCommandsChange(value === "true"),
			values: ["true", "false"],
		});

		// Hardware cursor toggle (insert after skill-commands)
		const skillCommandsIndex = items.findIndex((item) => item.id === "skill-commands");
		items.splice(skillCommandsIndex + 1, 0, {
			id: "show-hardware-cursor",
			label: "Show hardware cursor",
			description: "Show the terminal cursor while still positioning it for IME support",
			read: (settings) => String(settings.showHardwareCursor),
			write: (value) => callbacks.onShowHardwareCursorChange(value === "true"),
			values: ["true", "false"],
		});

		// Editor padding toggle (insert after show-hardware-cursor)
		const hardwareCursorIndex = items.findIndex((item) => item.id === "show-hardware-cursor");
		items.splice(hardwareCursorIndex + 1, 0, {
			id: "editor-padding",
			label: "Editor padding",
			description: "Horizontal padding for input editor (0-3)",
			read: (settings) => String(settings.editorPaddingX),
			write: (value) => callbacks.onEditorPaddingXChange(parseInt(value, 10)),
			values: ["0", "1", "2", "3"],
		});

		// Autocomplete max visible toggle (insert after editor-padding)
		const editorPaddingIndex = items.findIndex((item) => item.id === "editor-padding");
		items.splice(editorPaddingIndex + 1, 0, {
			id: "autocomplete-max-visible",
			label: "Autocomplete max items",
			description: "Max visible items in autocomplete dropdown (3-20)",
			read: (settings) => String(settings.autocompleteMaxVisible),
			write: (value) => callbacks.onAutocompleteMaxVisibleChange(parseInt(value, 10)),
			values: ["3", "5", "7", "10", "15", "20"],
		});

		// Clear on shrink toggle (insert after autocomplete-max-visible)
		const autocompleteIndex = items.findIndex((item) => item.id === "autocomplete-max-visible");
		items.splice(autocompleteIndex + 1, 0, {
			id: "clear-on-shrink",
			label: "Clear on shrink",
			description: "Clear empty rows when content shrinks (may cause flicker)",
			read: (settings) => String(settings.clearOnShrink),
			write: (value) => callbacks.onClearOnShrinkChange(value === "true"),
			values: ["true", "false"],
		});

		// Terminal progress toggle (insert after clear-on-shrink)
		const clearOnShrinkIndex = items.findIndex((item) => item.id === "clear-on-shrink");
		items.splice(clearOnShrinkIndex + 1, 0, {
			id: "terminal-progress",
			label: "Terminal progress",
			description:
				"Show OSC 9;4 progress in the terminal tab bar or taskbar: running, paused while Volt waits on you, or error after a failed turn",
			read: (settings) => String(settings.showTerminalProgress),
			write: (value) => callbacks.onShowTerminalProgressChange(value === "true"),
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
				read: (settings) => settings.turnDoneAlert ?? "off",
				write: (value) => callbacks.onTurnDoneAlertChange?.(value as TurnDoneAlert),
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
			read: (settings) => String(settings.programStatus),
			write: (value) => callbacks.onProgramStatusChange(value === "true"),
			values: ["true", "false"],
		});

		// Working directory toggle (insert after program-status)
		const programStatusIndex = items.findIndex((item) => item.id === "program-status");
		items.splice(programStatusIndex + 1, 0, {
			id: "report-working-directory",
			label: "Report working directory",
			description:
				"Tell the terminal the conversation's directory (OSC 7), so a new tab or split opens there; Volt reports the shell's again when it quits or suspends",
			read: (settings) => String(settings.reportWorkingDirectory),
			write: (value) => callbacks.onReportWorkingDirectoryChange(value === "true"),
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
				read: (settings) =>
					settings.promptCacheKeepAlive ? formatPromptCacheKeepAlive(settings.promptCacheKeepAlive) : "off",
				write: (value) => {
					const mode = parsePromptCacheKeepAlive(value);
					if (mode !== undefined) return callbacks.onPromptCacheKeepAliveChange?.(mode);
				},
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

		this.settingsList = settingsList(
			items,
			config,
			Math.max(5, Math.min(16, terminalRows - 16)),
			callbacks.onEdit,
			callbacks.onCancel,
			"main",
			callbacks.requestRender,
		);

		this.handleInput = (data) => {
			if (callbacks.allowInput?.(data) !== false) this.settingsList.handleInput(data);
		};
		this.addChild(this.settingsList);
		this.addChild(new DynamicBorder());
	}

	getSettingsList(): SettingsList {
		return this.settingsList;
	}
}
