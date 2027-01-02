import type { ThinkingLevel } from "@hansjm10/volt-agent-core";
import type { Transport } from "@hansjm10/volt-ai";
import { getCapabilities, type ScrollViewScrollbar, type SelectItem } from "@hansjm10/volt-tui";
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
import type { DisplayRow } from "./dialog-chrome.ts";
import { keyDisplayText } from "./keybinding-hints.ts";

export const SETTINGS_SECTIONS = [
	"Agent",
	"Review",
	"Messages",
	"Interface",
	"Images",
	"Terminal",
	"Privacy & trust",
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export type SettingsCategoryFilter = "all" | SettingsSection;

/** Where the settings open, for a command that leads to some of them. Without it they open on all of them. */
export interface SettingsStart {
	/** The category that shows. */
	readonly category?: SettingsSection;
	/** The id of a setting to open on, in its category, with its editor open when it has one. */
	readonly edit?: string;
}

const THINKING_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning (~1k tokens)",
	low: "Light reasoning (~2k tokens)",
	medium: "Moderate reasoning (~8k tokens)",
	high: "Deep reasoning (~16k tokens)",
	xhigh: "Extra-high reasoning",
	max: "Maximum available reasoning",
};

const PERSONALITY_DESCRIPTIONS: Record<Personality, string> = {
	default: "Balanced, collaborative tone calibrated to context",
	pragmatic: "Direct, concise, and solutions-oriented",
	"simplified-technical": "Short, active-voice technical sentences (ASD-STE100 style)",
};

const DEFAULT_PROJECT_TRUST_LABELS: Record<DefaultProjectTrust, string> = {
	ask: "Ask",
	always: "Always trust",
	never: "Never trust",
};

const DEFAULT_PROJECT_TRUST_DESCRIPTIONS: Record<DefaultProjectTrust, string> = {
	ask: "Prompt before loading untrusted project settings or extensions",
	always: "Automatically trust project-level settings and extensions",
	never: "Ignore project-level settings and extensions unless explicitly trusted",
};

const DEFAULT_PROJECT_TRUST_BY_LABEL = new Map(
	Object.entries(DEFAULT_PROJECT_TRUST_LABELS).map(([value, label]) => [label, value as DefaultProjectTrust]),
);

const TRANSPORT_DESCRIPTIONS: Record<Transport, string> = {
	sse: "Server-sent events over HTTP",
	websocket: "Persistent WebSocket connection where supported",
	"websocket-cached": "Persistent WebSocket with server-side context caching",
	auto: "Use each provider's recommended transport",
};

const DOUBLE_ESCAPE_DESCRIPTIONS: Record<SettingsConfig["doubleEscapeAction"], string> = {
	tree: "Open the conversation tree (/tree)",
	fork: "Fork the conversation from an earlier turn (/fork)",
	none: "Do nothing on double Escape",
};

const TREE_FILTER_DESCRIPTIONS: Record<SettingsConfig["treeFilterMode"], string> = {
	default: "Standard conversation entries",
	"no-tools": "Hide tool calls and results",
	"user-only": "Show only user messages",
	"labeled-only": "Show only labeled checkpoints",
	all: "Show all entries including internal records",
};

const SCROLLBAR_DESCRIPTIONS: Record<ScrollViewScrollbar, string> = {
	auto: "Show scrollbar only when transcript overflows",
	always: "Always reserve and display the scrollbar",
	hidden: "Never show the scrollbar in fullscreen mode",
};

const TURN_DONE_ALERT_DESCRIPTIONS: Record<TurnDoneAlert, string> = {
	off: "No alert when an unfocused turn finishes",
	bell: "Emit terminal bell (BEL)",
	notify: "Send a desktop notification",
	sound: "Play the built-in kalimba chime",
};

const SESSION_MODEL_LABEL = "session model";
const REVIEW_MODEL_LABEL = "same as the review model";
const STANDARD_ENGINE_LABEL = "standard";
/** What a review setting that lists or names nothing reads as. */
const NONE_LABEL = "none";
/** The tools every review has, whatever `reviewTools` names: they read the snapshot the review captured. */
const REVIEW_SNAPSHOT_TOOLS = "review_changed_files · review_diff · review_file · review_search · review_tree";
const CONTEXT_WARNING_TOKEN_PRESETS = [0, 250_000, 350_000, 500_000, 750_000] as const;
const PROMPT_CACHE_KEEPALIVE_MINUTE_PRESETS = [0, 5, 15, 30, 60] as const;

export function normalizeContextWarningTokens(raw: number | undefined): number {
	return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 350_000;
}

export function formatContextWarningTokens(tokens: number): string {
	if (tokens === 0) return "off";
	if (tokens % 1000 === 0) return `${tokens / 1000}k`;
	return String(tokens);
}

export function parseContextWarningTokens(value: string): number {
	if (value === "off") return 0;
	if (value.endsWith("k")) return Math.floor(Number(value.slice(0, -1)) * 1000);
	return Math.floor(Number(value));
}

export function contextWarningChoices(warnings: WarningSettings, extraFormattedChoice?: string): string[] {
	const tokenSet = new Set<number>([
		...CONTEXT_WARNING_TOKEN_PRESETS,
		normalizeContextWarningTokens(warnings.contextTokens),
	]);
	if (extraFormattedChoice && extraFormattedChoice !== "unverified") {
		const parsed = parseContextWarningTokens(extraFormattedChoice);
		if (Number.isFinite(parsed) && parsed >= 0) tokenSet.add(parsed);
	}
	return [...tokenSet].sort((a, b) => a - b).map(formatContextWarningTokens);
}

function formatCompactionThreshold(tokens: number): string {
	return tokens === 0 ? "default" : formatContextWarningTokens(tokens);
}

function formatKeepAliveMinutesLabel(minutes: number): string {
	return minutes === 0 ? "while working" : `${minutes} min idle`;
}

function formatPromptCacheKeepAlive(config: PromptCacheKeepAliveConfig): string {
	if (!config.enabled) return "off";
	return formatKeepAliveMinutesLabel(Math.round(config.idleWindowMs) / 60_000);
}

function describePromptCacheKeepAliveChoice(mode: "off" | number, label: string): string {
	if (mode === "off") return "Do not refresh prompt caches in the background";
	if (mode === 0) return "Refresh prompt caches only while a turn is active";
	return `Keep refreshing prompt caches for ${label.replace(" idle", "")} after work finishes`;
}

function parseHttpIdleTimeoutChoiceLabel(label: string): number | undefined {
	for (const choice of HTTP_IDLE_TIMEOUT_CHOICES) {
		if (choice.label === label) return choice.timeoutMs;
	}
	const secMatch = /^(\d+(?:\.\d+)?) sec$/.exec(label);
	if (secMatch) {
		const ms = Math.round(Number(secMatch[1]) * 1000);
		if (Number.isFinite(ms) && ms >= 0) return ms;
	}
	return undefined;
}

function buildHttpIdleTimeoutChoices(
	configuredMs: number,
	extraLabels: readonly (string | undefined)[] = [],
): { label: string; timeoutMs: number }[] {
	const byTimeout = new Map<number, string>();
	for (const choice of HTTP_IDLE_TIMEOUT_CHOICES) {
		byTimeout.set(choice.timeoutMs, choice.label);
	}
	const addTimeoutMs = (rawMs: number) => {
		if (Number.isFinite(rawMs) && rawMs >= 0) {
			const normalized = Math.floor(rawMs);
			if (!byTimeout.has(normalized)) {
				byTimeout.set(normalized, formatHttpIdleTimeoutMs(normalized));
			}
		}
	};
	addTimeoutMs(configuredMs);
	for (const extra of extraLabels) {
		if (!extra || extra === "unverified") continue;
		const parsed = parseHttpIdleTimeoutChoiceLabel(extra);
		if (parsed !== undefined) addTimeoutMs(parsed);
	}
	return [...byTimeout.entries()]
		.map(([timeoutMs, label]) => ({ label, timeoutMs }))
		.sort((left, right) => {
			const leftOrder = left.timeoutMs === 0 ? Number.POSITIVE_INFINITY : left.timeoutMs;
			const rightOrder = right.timeoutMs === 0 ? Number.POSITIVE_INFINITY : right.timeoutMs;
			return leftOrder - rightOrder;
		});
}

function parsePromptCacheKeepAliveLabel(label: string): "off" | number | undefined {
	if (label === "off") return "off";
	if (label === "while working") return 0;
	const minMatch = /^(\d+(?:\.\d+)?) min idle$/.exec(label);
	if (minMatch) {
		const minutes = Number(minMatch[1]);
		if (Number.isFinite(minutes) && minutes >= 0) return minutes;
	}
	return undefined;
}

function buildPromptCacheKeepAliveChoices(
	config: PromptCacheKeepAliveConfig,
	extraLabels: readonly (string | undefined)[] = [],
): { label: string; mode: "off" | number; description: string }[] {
	const minuteSet = new Set<number>(PROMPT_CACHE_KEEPALIVE_MINUTE_PRESETS);
	if (config.enabled) {
		const configuredMinutes = Math.round(config.idleWindowMs) / 60_000;
		if (Number.isFinite(configuredMinutes) && configuredMinutes >= 0) {
			minuteSet.add(configuredMinutes);
		}
	}
	for (const extra of extraLabels) {
		if (!extra || extra === "unverified") continue;
		const parsed = parsePromptCacheKeepAliveLabel(extra);
		if (typeof parsed === "number") minuteSet.add(parsed);
	}
	const sortedMinutes = [...minuteSet].sort((a, b) => a - b);
	const choices: { label: string; mode: "off" | number; description: string }[] = [
		{
			label: "off",
			mode: "off",
			description: describePromptCacheKeepAliveChoice("off", "off"),
		},
	];
	for (const minutes of sortedMinutes) {
		const label = formatKeepAliveMinutesLabel(minutes);
		choices.push({
			label,
			mode: minutes,
			description: describePromptCacheKeepAliveChoice(minutes, label),
		});
	}
	return choices;
}

/** An engine an extension offers for reviews, by the word that chooses it (`--engine <word>`). */
export interface ReviewEngineChoice {
	word: string;
	description: string;
	/** What choosing it costs compared with the standard review. */
	cost?: string;
}

/** A tool a review can be given, as the conversation lists it. */
export interface ReviewToolChoice {
	name: string;
	description: string;
	/** `builtin`, or where the extension that registered it comes from. */
	source: string;
	/** Whether the conversation's own turns have it now. */
	active: boolean;
}

export interface SettingsConfig {
	/** Active global settings profile name, when one is selected. */
	activeProfile?: string;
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
	/** The model that verifies a review's findings; absent when the review model does. */
	reviewVerifierModel?: string;
	/** Model references (provider/id) available for the review model submenus. */
	availableModels: string[];
	/** The word of the engine `/review` runs on when none is named; absent for the standard review. */
	reviewEngine?: string;
	/** The engines extensions offer. Absent when the host could not say. */
	reviewEngines?: readonly ReviewEngineChoice[];
	/** The auxiliary tools reviews may use: the `reviewTools` setting. */
	reviewTools: readonly string[];
	/** The tools a review can be given. Absent when the host could not say. */
	reviewableTools?: readonly ReviewToolChoice[];
	/** The command of `reviewSetup`, which prepares each checkout those tools run in. */
	reviewSetupCommand?: string;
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

/** Host changes return the intent to await; display changes write synchronously to the TUI's manager. */
export type SettingChange<T> = (value: T) => void | Promise<void>;

export interface SettingsEdit {
	list: "main" | "warnings";
	id: string;
	label: string;
	requested: string;
	write(): void | Promise<void>;
	read(config: SettingsConfig): string;
	settleWrite(saved: boolean): void;
	/** Clear in-flight spinner state when an edit is abandoned across a conversation move without marking unverified. */
	cancelCheck?(): void;
	finish(effective: string | undefined, feedback: string | undefined, snapshot?: SettingsConfig): void;
}

export interface SettingsCallbacks {
	/** Check before the list advances a choice, including in an open picker modal. */
	allowInput?: (data: string) => boolean;
	/** Direct predicate for non-cancel pointer/action gating (avoids keybinding-dependent key probes). */
	allowAction?: () => boolean;
	/** Direct predicate for cancel/back gating (avoids hardcoded Escape probes when cancel is rebound). */
	allowCancel?: () => boolean;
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
	onReviewVerifierModelChange: SettingChange<string | undefined>;
	/** The word of an extension's engine; undefined for the standard review. */
	onReviewEngineChange: (engine: string | undefined) => void;
	onReviewToolsChange: (toolNames: string[]) => void;
	onReviewSetupCommandChange: (command: string | undefined) => void;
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

export type SettingControl =
	| { readonly kind: "toggle" }
	| {
			readonly kind: "picker";
			readonly pickerTitle: string;
			readonly pickerDescription: string;
			getOptions(record: SettingRecord): SelectItem[];
			getInitialSelection?(record: SettingRecord): string;
			getRightLabel?(record: SettingRecord): string;
			onHighlight?(value: string): void;
			onCancelPicker?(): void;
	  }
	| {
			/** A checklist. Its value is one string, as `checklistValue` writes the checked options. */
			readonly kind: "multi";
			readonly pickerTitle: string;
			readonly pickerDescription: string;
			/** Shown under the description, such as what applies whatever is checked. */
			readonly introRows?: readonly DisplayRow[];
			/** The value of nothing checked, which is what the row then shows. */
			readonly emptyValue: string;
			/** Shown in place of a list that offers nothing. */
			readonly emptyText: string;
			getOptions(record: SettingRecord): SelectItem[];
	  }
	| {
			/** Free text on one line. */
			readonly kind: "text";
			readonly pickerTitle: string;
			readonly pickerDescription: string;
			/** Shown dimmed while the field is empty. */
			readonly placeholder?: string;
			/** The value of no text, which is what the row then shows. Saving an empty field gives it. */
			readonly emptyValue: string;
	  };

const CHECKLIST_SEPARATOR = ", ";

/** A checklist's value: the checked options' values in the order given, or `emptyValue` for none. */
export function checklistValue(checked: readonly string[], emptyValue: string): string {
	return checked.length === 0 ? emptyValue : checked.join(CHECKLIST_SEPARATOR);
}

/** The options' values that a checklist's value names. */
export function checklistChecked(value: string, emptyValue: string): string[] {
	return value === emptyValue || value === "" ? [] : value.split(CHECKLIST_SEPARATOR);
}

export interface SettingDefinition {
	readonly id: string;
	readonly label: string;
	readonly description: string;
	readonly section: SettingsSection;
	readonly keywords?: readonly string[];
	readonly list: SettingsEdit["list"];
	readonly control: SettingControl;
	read(config: SettingsConfig): string;
	write: SettingChange<string>;
}

export interface SettingRecord {
	readonly def: SettingDefinition;
	effective: string;
	choiceBase: string;
	issued: number;
	accepted: { order: number; value: string };
	refused: boolean;
	checking: boolean;
	feedback: string | undefined;
	dynamicChoices?: readonly string[];
}

export interface ThemePreviewHooks {
	readTheme(settings: SettingsConfig): string;
	commitTheme(value: string): void;
	getActiveThemeName(): string | undefined;
	getPickerCurrentThemeLabel(record: SettingRecord): string;
	previewTheme(value: string): void;
	cancelThemePreview(): void;
}

/** The values a setting holds or held that `offered` lacks, so a list can still show and keep them. */
function unlistedValues(offered: ReadonlySet<string>, held: readonly (string | undefined)[]): string[] {
	const unlisted = new Set<string>();
	for (const raw of held) {
		const value = raw?.trim();
		if (value && value !== "unverified" && !offered.has(value)) unlisted.add(value);
	}
	return [...unlisted];
}

/** A model setting's choices: what it falls back to, a configured model the catalog lacks, then the catalog. */
function modelChoices(
	fallback: SelectItem,
	availableModels: readonly string[],
	held: readonly (string | undefined)[],
): SelectItem[] {
	return [
		fallback,
		...unlistedValues(new Set([fallback.value, ...availableModels]), held).map((reference) => ({
			value: reference,
			label: reference,
			description: "Currently configured (not in active catalog)",
		})),
		...availableModels.map((reference) => ({ value: reference, label: reference })),
	];
}

export function buildSettingRecords(
	config: SettingsConfig,
	callbacks: SettingsCallbacks,
	themeHooks: ThemePreviewHooks,
): SettingRecord[] {
	const supportsImages = getCapabilities().images;
	const followUpKey = keyDisplayText("app.message.followUp");
	const followUpSubject = followUpKey || "Follow-up shortcut";
	const followUpPickerDescription = followUpKey
		? `How queued ${followUpKey} follow-up messages are delivered`
		: "How queued follow-up messages are delivered";

	const defs: SettingDefinition[] = [
		// ── Agent ──────────────────────────────────────────────────────────
		{
			id: "autocompact",
			label: "Auto-compact",
			description: "Automatically compact context when it gets too large",
			section: "Agent",
			keywords: ["compaction", "context"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.autoCompact),
			write: (value) => callbacks.onAutoCompactChange(value === "true"),
		},
	];

	if (config.currentModel) {
		const modelName = config.currentModel;
		const normalizeCompactionTokens = (raw: number) => (Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0);
		defs.push({
			id: "compact-at",
			label: "Compact at",
			description: `Auto-compact ${modelName} at this token count. Default uses the context limit; requires Auto-compact. Custom counts can be set in settings.json.`,
			section: "Agent",
			keywords: ["compaction", "threshold", "tokens", modelName],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Compact At",
				pickerDescription: `Select auto-compaction token threshold for ${modelName}`,
				getOptions: (record) => {
					const tokenSet = new Set<number>([
						0,
						100_000,
						150_000,
						200_000,
						250_000,
						350_000,
						500_000,
						750_000,
						normalizeCompactionTokens(config.compactionThresholdTokens),
					]);
					for (const extra of [record.accepted.value, record.effective]) {
						if (!extra || extra === "unverified") continue;
						const parsed = extra === "default" ? 0 : parseContextWarningTokens(extra);
						if (Number.isFinite(parsed) && parsed >= 0) tokenSet.add(parsed);
					}
					return [...tokenSet]
						.sort((a, b) => a - b)
						.map(formatCompactionThreshold)
						.map((choice) => ({
							value: choice,
							label: choice,
							description:
								choice === "default"
									? `Use ${modelName}'s context window limit`
									: `Compact at ${choice} context tokens`,
						}));
				},
			},
			read: (settings) => formatCompactionThreshold(normalizeCompactionTokens(settings.compactionThresholdTokens)),
			write: (value) =>
				callbacks.onCompactionThresholdChange(value === "default" ? 0 : parseContextWarningTokens(value)),
		});
	}

	defs.push(
		{
			id: "personality",
			label: "Personality",
			description: "Communication style for Volt's built-in system prompt",
			section: "Agent",
			keywords: ["tone", "style", "prompt"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Personality",
				pickerDescription: "Select communication style for Volt's system prompt",
				getOptions: () =>
					PERSONALITIES.map((personality) => ({
						value: personality,
						label: personality,
						description: PERSONALITY_DESCRIPTIONS[personality],
					})),
			},
			read: (settings) => settings.personality,
			write: (value) => callbacks.onPersonalityChange(value as Personality),
		},
		{
			id: "thinking",
			label: "Thinking level",
			description: "Reasoning depth for thinking-capable models",
			section: "Agent",
			keywords: ["reasoning", "effort"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Thinking Level",
				pickerDescription: "Select reasoning depth for thinking-capable models",
				getOptions: () =>
					config.availableThinkingLevels.map((level) => ({
						value: level,
						label: level,
						description: THINKING_DESCRIPTIONS[level],
					})),
			},
			read: (settings) => settings.thinkingLevel,
			write: (value) => callbacks.onThinkingLevelChange(value as ThinkingLevel),
		},
		{
			id: "hide-thinking",
			label: "Hide thinking",
			description: "Hide thinking blocks in assistant responses",
			section: "Agent",
			keywords: ["reasoning", "fold"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.hideThinkingBlock),
			write: (value) => callbacks.onHideThinkingBlockChange(value === "true"),
		},

		// ── Review ─────────────────────────────────────────────────────────
		{
			id: "review-model",
			label: "Review model",
			description: "Model used by /review (falls back to the session model)",
			section: "Review",
			keywords: ["model", "discovery"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Review Model",
				pickerDescription: "Select the model used by /review",
				getOptions: (record) =>
					modelChoices(
						{
							value: SESSION_MODEL_LABEL,
							label: SESSION_MODEL_LABEL,
							description: "Use whatever model the session is on",
						},
						config.availableModels,
						[config.reviewModel, record.accepted.value, record.effective],
					),
			},
			read: (settings) => settings.reviewModel?.trim() || SESSION_MODEL_LABEL,
			write: (value) => callbacks.onReviewModelChange(value === SESSION_MODEL_LABEL ? undefined : value),
		},
		{
			id: "review-verifier-model",
			label: "Verifier model",
			description: "Model that independently verifies what /review found (falls back to the review model)",
			section: "Review",
			keywords: ["model", "verification", "verify"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Verifier Model",
				pickerDescription: "Select the model that verifies what /review found",
				getOptions: (record) =>
					modelChoices(
						{
							value: REVIEW_MODEL_LABEL,
							label: REVIEW_MODEL_LABEL,
							description: "Verify with the model that reviews",
						},
						config.availableModels,
						[config.reviewVerifierModel, record.accepted.value, record.effective],
					),
			},
			read: (settings) => settings.reviewVerifierModel?.trim() || REVIEW_MODEL_LABEL,
			write: (value) => callbacks.onReviewVerifierModelChange(value === REVIEW_MODEL_LABEL ? undefined : value),
		},
		{
			id: "review-engine",
			label: "Default engine",
			description:
				"Engine /review runs on when none is named: the standard review, or an engine an extension adds. --engine chooses another for one review.",
			section: "Review",
			keywords: ["engine", "swarm", "extension"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Default Review Engine",
				pickerDescription: config.reviewEngines
					? "Select the engine /review runs on when none is named"
					: "The host's review engines could not be read: only the standard engine and the configured one are listed",
				getOptions: (record) => {
					const engines = config.reviewEngines ?? [];
					const offered = new Set([STANDARD_ENGINE_LABEL, ...engines.map((engine) => engine.word)]);
					return [
						{
							value: STANDARD_ENGINE_LABEL,
							label: STANDARD_ENGINE_LABEL,
							description: "The built-in review: discovery, then independent verification",
						},
						...unlistedValues(offered, [config.reviewEngine, record.accepted.value, record.effective]).map(
							(word) => ({
								value: word,
								label: word,
								description:
									config.reviewEngines === undefined
										? "Currently configured (available engines could not be read)"
										: "Currently configured (not among the engines this host lists)",
							}),
						),
						...engines.map((engine) => ({
							value: engine.word,
							label: engine.word,
							description:
								engine.cost === undefined ? engine.description : `${engine.description} ${engine.cost}`,
						})),
					];
				},
			},
			read: (settings) => settings.reviewEngine?.trim() || STANDARD_ENGINE_LABEL,
			write: (value) => callbacks.onReviewEngineChange(value === STANDARD_ENGINE_LABEL ? undefined : value),
		},
		{
			id: "review-tools",
			label: "Auxiliary tools",
			description:
				"Extra tools every review engine may use, such as bash. They run in a disposable checkout of the reviewed head; the review's own snapshot tools are always on.",
			section: "Review",
			keywords: ["tools", "bash", "checks", "tests"],
			list: "main",
			control: {
				kind: "multi",
				pickerTitle: "Auxiliary Review Tools",
				pickerDescription:
					"Extra tools every review engine may use. They run in a disposable checkout of the reviewed head, never in your working tree.",
				introRows: [
					{ text: "" },
					{ text: "ALWAYS ON", tone: "accent" },
					{ text: REVIEW_SNAPSHOT_TOOLS, tone: "muted", wrap: true },
					...(config.reviewableTools
						? []
						: [
								{ text: "" },
								{
									text: "The conversation's tools could not be read: only the configured ones are listed.",
									tone: "warning" as const,
									wrap: true,
								},
							]),
				],
				emptyValue: NONE_LABEL,
				emptyText: config.reviewableTools
					? "This conversation has no tool a review can be given."
					: "No auxiliary tool is configured.",
				getOptions: (record) => {
					const tools = config.reviewableTools ?? [];
					const configured = [config.reviewTools, record.accepted.value, record.effective].flatMap((held) =>
						typeof held === "string" ? checklistChecked(held, NONE_LABEL) : held,
					);
					return [
						...tools.map((tool) => ({
							value: tool.name,
							label: tool.name,
							description: `${tool.source}${tool.active ? " · active" : ""} · ${tool.description}`,
						})),
						...unlistedValues(new Set(tools.map((tool) => tool.name)), configured).map((name) => ({
							value: name,
							label: name,
							description:
								config.reviewableTools === undefined
									? "Configured (available tools could not be read)"
									: "Configured (not among the tools this conversation gives a review)",
						})),
					];
				},
			},
			read: (settings) => checklistValue(settings.reviewTools, NONE_LABEL),
			write: (value) => callbacks.onReviewToolsChange(checklistChecked(value, NONE_LABEL)),
		},
		{
			id: "review-setup",
			label: "Checkout setup",
			description:
				"Shell command run first in each disposable checkout a review's auxiliary tools run in, such as installing dependencies. Its time limit is reviewSetup.timeoutMs in settings.json (ten minutes by default).",
			section: "Review",
			keywords: ["setup", "install", "dependencies", "command", "checkout"],
			list: "main",
			control: {
				kind: "text",
				pickerTitle: "Review Checkout Setup",
				pickerDescription:
					"Shell command Volt runs in each disposable checkout before a review's auxiliary tools use it. It applies only with auxiliary tools; leave it empty for none.",
				placeholder: "npm ci --ignore-scripts",
				emptyValue: NONE_LABEL,
			},
			read: (settings) => settings.reviewSetupCommand?.trim() || NONE_LABEL,
			write: (value) => callbacks.onReviewSetupCommandChange(value === NONE_LABEL ? undefined : value),
		},

		// ── Messages ───────────────────────────────────────────────────────
		{
			id: "steering-mode",
			label: "Steering mode",
			description:
				"Enter while streaming queues steering messages. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.",
			section: "Messages",
			keywords: ["queue", "streaming"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Steering Mode",
				pickerDescription: "How queued steering messages are delivered while streaming",
				getOptions: () => [
					{
						value: "one-at-a-time",
						label: "one-at-a-time",
						description: "Deliver one steering message and wait for the response",
					},
					{
						value: "all",
						label: "all",
						description: "Deliver all queued steering messages at once",
					},
				],
			},
			read: (settings) => settings.steeringMode,
			write: (value) => callbacks.onSteeringModeChange(value as SettingsConfig["steeringMode"]),
		},
		{
			id: "follow-up-mode",
			label: "Follow-up mode",
			description: `${followUpSubject} queues follow-up messages until agent stops. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.`,
			section: "Messages",
			keywords: ["queue", "followup"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Follow-up Mode",
				pickerDescription: followUpPickerDescription,
				getOptions: () => [
					{
						value: "one-at-a-time",
						label: "one-at-a-time",
						description: "Deliver one follow-up message and wait for the response",
					},
					{
						value: "all",
						label: "all",
						description: "Deliver all queued follow-up messages at once",
					},
				],
			},
			read: (settings) => settings.followUpMode,
			write: (value) => callbacks.onFollowUpModeChange(value as SettingsConfig["followUpMode"]),
		},
		{
			id: "transport",
			label: "Transport",
			description: "Preferred transport for providers that support multiple transports",
			section: "Messages",
			keywords: ["sse", "websocket", "http", "network"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Transport",
				pickerDescription: "Preferred network transport for multi-transport providers",
				getOptions: () =>
					(["sse", "websocket", "websocket-cached", "auto"] as const).map((transport) => ({
						value: transport,
						label: transport,
						description: TRANSPORT_DESCRIPTIONS[transport],
					})),
			},
			read: (settings) => settings.transport,
			write: (value) => callbacks.onTransportChange(value as Transport),
		},
		{
			id: "http-idle-timeout",
			label: "HTTP idle timeout",
			description:
				"Maximum idle gap while waiting for HTTP headers or body chunks. Disable for local models that pause longer than five minutes.",
			section: "Messages",
			keywords: ["network", "timeout", "local"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "HTTP Idle Timeout",
				pickerDescription: "Maximum idle gap while waiting for HTTP headers or chunks",
				getOptions: (record) =>
					buildHttpIdleTimeoutChoices(config.httpIdleTimeoutMs, [record.accepted.value, record.effective]).map(
						(choice) => ({
							value: choice.label,
							label: choice.label,
							description:
								choice.timeoutMs === 0
									? "No idle timeout (recommended for slow local models)"
									: `Abort stalled HTTP streams after ${choice.label} of inactivity`,
						}),
					),
			},
			read: (settings) =>
				formatHttpIdleTimeoutMs(
					Number.isFinite(settings.httpIdleTimeoutMs) && settings.httpIdleTimeoutMs >= 0
						? Math.floor(settings.httpIdleTimeoutMs)
						: 0,
				),
			write: (value) => {
				const parsed = parseHttpIdleTimeoutChoiceLabel(value);
				if (parsed !== undefined) return callbacks.onHttpIdleTimeoutMsChange(parsed);
			},
		},
	);

	if (callbacks.onPromptCacheKeepAliveChange && config.promptCacheKeepAlive) {
		const initialKeepAlive = config.promptCacheKeepAlive;
		defs.push({
			id: "prompt-cache-keepalive",
			label: "Prompt cache keepalive",
			description:
				"Refresh supported prompt caches shortly before expiry while work runs and for this long after it finishes",
			section: "Messages",
			keywords: ["cache", "ttl", "refresh"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Prompt Cache Keepalive",
				pickerDescription: "How long supported prompt caches stay warm after work finishes",
				getOptions: (record) =>
					buildPromptCacheKeepAliveChoices(initialKeepAlive, [record.accepted.value, record.effective]).map(
						(choice) => ({
							value: choice.label,
							label: choice.label,
							description: choice.description,
						}),
					),
			},
			read: (settings) =>
				settings.promptCacheKeepAlive ? formatPromptCacheKeepAlive(settings.promptCacheKeepAlive) : "off",
			write: (value) => {
				const mode = parsePromptCacheKeepAliveLabel(value);
				if (mode !== undefined) return callbacks.onPromptCacheKeepAliveChange?.(mode);
			},
		});
	}

	// ── Interface ──────────────────────────────────────────────────────────
	const autocompleteChoices = [
		...new Set([
			3,
			5,
			7,
			10,
			15,
			20,
			...(Number.isInteger(config.autocompleteMaxVisible) &&
			config.autocompleteMaxVisible >= 3 &&
			config.autocompleteMaxVisible <= 20
				? [config.autocompleteMaxVisible]
				: []),
		]),
	]
		.sort((a, b) => a - b)
		.map(String);

	defs.push(
		{
			id: "theme",
			label: "Theme",
			description: "Color theme for the interface",
			section: "Interface",
			keywords: ["colors", "dark", "light", "appearance"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Theme",
				pickerDescription: "Select color theme",
				getOptions: () =>
					config.availableThemes.map((themeName) => ({
						value: themeName,
						label: themeName,
					})),
				getInitialSelection: (record) => themeHooks.getActiveThemeName() ?? record.effective,
				getRightLabel: (record) => `Current: ${themeHooks.getPickerCurrentThemeLabel(record)}`,
				onHighlight: (value) => themeHooks.previewTheme(value),
				onCancelPicker: () => themeHooks.cancelThemePreview(),
			},
			read: (settings) => themeHooks.readTheme(settings),
			write: (value) => themeHooks.commitTheme(value),
		},
		{
			id: "tui-mode",
			label: "TUI mode",
			description: "Interface layout; regular uses native scrollback and fullscreen uses a fixed viewport",
			section: "Interface",
			keywords: ["fullscreen", "regular", "altscreen", "scrollback", "layout"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "TUI Mode",
				pickerDescription: "Select terminal rendering mode",
				getOptions: () => [
					{ value: "regular", label: "regular", description: "Native terminal scrollback" },
					{ value: "fullscreen", label: "fullscreen", description: "Fixed alternate-screen viewport" },
				],
			},
			read: (settings) => settings.tuiMode,
			write: (value) => callbacks.onTuiModeChange(value as TuiMode),
		},
		{
			id: "fullscreen-exit-output",
			label: "Fullscreen exit output",
			description: "Print the transcript or only a session resume hint when exiting fullscreen mode",
			section: "Interface",
			keywords: ["quit", "transcript", "resume"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Fullscreen Exit Output",
				pickerDescription: "What Volt prints to the main terminal screen on exit",
				getOptions: () => [
					{ value: "transcript", label: "transcript", description: "Print the conversation transcript on exit" },
					{ value: "resume-hint", label: "resume-hint", description: "Print only a session resume command" },
				],
			},
			read: (settings) => settings.fullscreenExitOutput,
			write: (value) => callbacks.onFullscreenExitOutputChange(value as FullscreenExitOutput),
		},
		{
			id: "fullscreen-scrollbar",
			label: "Fullscreen scrollbar",
			description: "Scrollbar behavior in fullscreen mode; has no effect in regular mode",
			section: "Interface",
			keywords: ["scrollbar"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Fullscreen Scrollbar",
				pickerDescription: "Scrollbar visibility in fullscreen mode",
				getOptions: () =>
					(["auto", "always", "hidden"] as const).map((mode) => ({
						value: mode,
						label: mode,
						description: SCROLLBAR_DESCRIPTIONS[mode],
					})),
			},
			read: (settings) => settings.fullscreenScrollbar,
			write: (value) => callbacks.onFullscreenScrollbarChange(value as ScrollViewScrollbar),
		},
		{
			id: "collapse-finished-turns",
			label: "Collapse finished turns",
			description:
				"Fold a finished turn's tool calls and thinking into one summary row in fullscreen mode and /transcript",
			section: "Interface",
			keywords: ["fold", "turns", "summary"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.collapseFinishedTurns),
			write: (value) => callbacks.onCollapseFinishedTurnsChange(value === "true"),
		},
		{
			id: "collapse-changelog",
			label: "Collapse changelog",
			description: "Show condensed changelog after updates",
			section: "Interface",
			keywords: ["release", "updates"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.collapseChangelog),
			write: (value) => callbacks.onCollapseChangelogChange(value === "true"),
		},
		{
			id: "quiet-startup",
			label: "Quiet startup",
			description: "Disable verbose printing at startup",
			section: "Interface",
			keywords: ["banner", "header"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.quietStartup),
			write: (value) => callbacks.onQuietStartupChange(value === "true"),
		},
		{
			id: "double-escape-action",
			label: "Double-escape action",
			description: "Action when pressing Escape twice with empty editor",
			section: "Interface",
			keywords: ["shortcut", "tree", "fork"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Double-Escape Action",
				pickerDescription: "Action triggered by pressing Escape twice in an empty editor",
				getOptions: () =>
					(["tree", "fork", "none"] as const).map((action) => ({
						value: action,
						label: action,
						description: DOUBLE_ESCAPE_DESCRIPTIONS[action],
					})),
			},
			read: (settings) => settings.doubleEscapeAction,
			write: (value) => callbacks.onDoubleEscapeActionChange(value as SettingsConfig["doubleEscapeAction"]),
		},
		{
			id: "tree-filter-mode",
			label: "Tree filter mode",
			description: "Default filter when opening /tree",
			section: "Interface",
			keywords: ["tree", "history"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Tree Filter Mode",
				pickerDescription: "Default entry filter when opening /tree",
				getOptions: () =>
					(["default", "no-tools", "user-only", "labeled-only", "all"] as const).map((mode) => ({
						value: mode,
						label: mode,
						description: TREE_FILTER_DESCRIPTIONS[mode],
					})),
			},
			read: (settings) => settings.treeFilterMode,
			write: (value) => callbacks.onTreeFilterModeChange(value as SettingsConfig["treeFilterMode"]),
		},
		{
			id: "skill-commands",
			label: "Skill commands",
			description: "Register skills as /skill:name commands",
			section: "Interface",
			keywords: ["slash", "autocomplete"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.enableSkillCommands),
			write: (value) => callbacks.onEnableSkillCommandsChange(value === "true"),
		},
		{
			id: "show-hardware-cursor",
			label: "Show hardware cursor",
			description: "Show the terminal cursor while still positioning it for IME support",
			section: "Interface",
			keywords: ["ime", "caret"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.showHardwareCursor),
			write: (value) => callbacks.onShowHardwareCursorChange(value === "true"),
		},
		{
			id: "editor-padding",
			label: "Editor padding",
			description: "Horizontal padding for input editor (0-3)",
			section: "Interface",
			keywords: ["composer", "margin"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Editor Padding",
				pickerDescription: "Horizontal cell padding inside the input editor",
				getOptions: () =>
					(["0", "1", "2", "3"] as const).map((padding) => ({
						value: padding,
						label: padding,
						description: `${padding} cell${padding === "1" ? "" : "s"} of horizontal padding`,
					})),
			},
			read: (settings) => String(settings.editorPaddingX),
			write: (value) => callbacks.onEditorPaddingXChange(parseInt(value, 10)),
		},
		{
			id: "autocomplete-max-visible",
			label: "Autocomplete max items",
			description: "Max visible items in autocomplete dropdown (3-20)",
			section: "Interface",
			keywords: ["suggestions", "popup"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Autocomplete Max Items",
				pickerDescription: "Maximum visible suggestions in the editor autocomplete menu",
				getOptions: () =>
					autocompleteChoices.map((count) => ({
						value: count,
						label: count,
						description: `Show up to ${count} suggestions at once`,
					})),
			},
			read: (settings) => String(settings.autocompleteMaxVisible),
			write: (value) => callbacks.onAutocompleteMaxVisibleChange(parseInt(value, 10)),
		},
	);

	// ── Images ─────────────────────────────────────────────────────────────
	if (supportsImages) {
		const imageWidthChoices = [
			...new Set([
				60,
				80,
				120,
				...(Number.isInteger(config.imageWidthCells) && config.imageWidthCells >= 1
					? [config.imageWidthCells]
					: []),
			]),
		]
			.sort((a, b) => a - b)
			.map(String);

		defs.push(
			{
				id: "show-images",
				label: "Show images",
				description: "Render images inline in terminal",
				section: "Images",
				keywords: ["kitty", "sixel", "iterm2", "graphics"],
				list: "main",
				control: { kind: "toggle" },
				read: (settings) => String(settings.showImages),
				write: (value) => callbacks.onShowImagesChange(value === "true"),
			},
			{
				id: "image-width-cells",
				label: "Image width",
				description: "Preferred inline image width in terminal cells",
				section: "Images",
				keywords: ["columns", "size"],
				list: "main",
				control: {
					kind: "picker",
					pickerTitle: "Image Width",
					pickerDescription: "Preferred inline image width in terminal columns",
					getOptions: () =>
						imageWidthChoices.map((cells) => ({
							value: cells,
							label: cells,
							description: `${cells} terminal columns wide`,
						})),
				},
				read: (settings) => String(settings.imageWidthCells),
				write: (value) => callbacks.onImageWidthCellsChange(parseInt(value, 10)),
			},
		);
	}

	defs.push(
		{
			id: "auto-resize-images",
			label: "Auto-resize images",
			description: "Resize large images to 2000x2000 max for better model compatibility",
			section: "Images",
			keywords: ["downscale"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.autoResizeImages),
			write: (value) => callbacks.onAutoResizeImagesChange(value === "true"),
		},
		{
			id: "block-images",
			label: "Block images",
			description: "Prevent images from being sent to LLM providers",
			section: "Images",
			keywords: ["privacy", "disable", "vision"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.blockImages),
			write: (value) => callbacks.onBlockImagesChange(value === "true"),
		},

		// ── Terminal ───────────────────────────────────────────────────────
		{
			id: "clear-on-shrink",
			label: "Clear on shrink",
			description: "Clear empty rows when content shrinks (may cause flicker)",
			section: "Terminal",
			keywords: ["redraw", "flicker"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.clearOnShrink),
			write: (value) => callbacks.onClearOnShrinkChange(value === "true"),
		},
		{
			id: "terminal-progress",
			label: "Terminal progress",
			description:
				"Show OSC 9;4 progress in the terminal tab bar or taskbar: running, paused while Volt waits on you, or error after a failed turn",
			section: "Terminal",
			keywords: ["osc", "taskbar", "tab"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.showTerminalProgress),
			write: (value) => callbacks.onShowTerminalProgressChange(value === "true"),
		},
		{
			id: "program-status",
			label: "Program status",
			description:
				"Tell terminals that support OSC 7501 whether Volt is idle, working, waiting on you, done, or failed",
			section: "Terminal",
			keywords: ["osc", "7501"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.programStatus),
			write: (value) => callbacks.onProgramStatusChange(value === "true"),
		},
		{
			id: "report-working-directory",
			label: "Report working directory",
			description:
				"Tell the terminal the conversation's directory (OSC 7), so a new tab or split opens there; Volt reports the shell's again when it quits or suspends",
			section: "Terminal",
			keywords: ["osc", "cwd", "directory"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.reportWorkingDirectory),
			write: (value) => callbacks.onReportWorkingDirectoryChange(value === "true"),
		},
	);

	if (callbacks.onTurnDoneAlertChange) {
		defs.push({
			id: "turn-done-alert",
			label: "Turn done alert",
			description:
				"Alert when Volt finishes a response while unfocused: terminal bell, desktop notification, or kalimba sound",
			section: "Terminal",
			keywords: ["bell", "notification", "sound", "kalimba", "chime"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Turn Done Alert",
				pickerDescription: "Alert emitted when a turn completes while terminal is unfocused",
				getOptions: () =>
					(["off", "bell", "notify", "sound"] as const).map((alert) => ({
						value: alert,
						label: alert,
						description: TURN_DONE_ALERT_DESCRIPTIONS[alert],
					})),
			},
			read: (settings) => settings.turnDoneAlert ?? "off",
			write: (value) => callbacks.onTurnDoneAlertChange?.(value as TurnDoneAlert),
		});
	}

	// ── Privacy & trust (including flattened Warnings) ─────────────────────
	defs.push(
		{
			id: "install-telemetry",
			label: "Install telemetry",
			description: "Send an anonymous version/update ping after changelog-detected updates",
			section: "Privacy & trust",
			keywords: ["analytics", "update", "ping"],
			list: "main",
			control: { kind: "toggle" },
			read: (settings) => String(settings.enableInstallTelemetry),
			write: (value) => callbacks.onEnableInstallTelemetryChange(value === "true"),
		},
		{
			id: "default-project-trust",
			label: "Default project trust",
			description: "Fallback behavior when no extension or saved trust decision decides project trust",
			section: "Privacy & trust",
			keywords: ["security", "project", "permissions"],
			list: "main",
			control: {
				kind: "picker",
				pickerTitle: "Default Project Trust",
				pickerDescription: "Fallback trust policy for unvisited projects",
				getOptions: () =>
					(["ask", "always", "never"] as const).map((trust) => ({
						value: DEFAULT_PROJECT_TRUST_LABELS[trust],
						label: DEFAULT_PROJECT_TRUST_LABELS[trust],
						description: DEFAULT_PROJECT_TRUST_DESCRIPTIONS[trust],
					})),
			},
			read: (settings) => DEFAULT_PROJECT_TRUST_LABELS[settings.defaultProjectTrust],
			write: (value) => {
				const trust = DEFAULT_PROJECT_TRUST_BY_LABEL.get(value);
				if (trust) callbacks.onDefaultProjectTrustChange(trust);
			},
		},
		{
			id: "anthropic-extra-usage",
			label: "Anthropic extra usage",
			description: "Warn when Anthropic subscription auth may use paid extra usage",
			section: "Privacy & trust",
			keywords: ["warnings", "warning", "billing", "subscription"],
			list: "warnings",
			control: { kind: "toggle" },
			read: ({ warnings }) => String(warnings.anthropicExtraUsage ?? true),
			write: (value) => callbacks.onWarningsChange({ anthropicExtraUsage: value === "true" }),
		},
		{
			id: "context-tokens",
			label: "Context usage",
			description: "Warn in the footer at this context token count. The default is 350k.",
			section: "Privacy & trust",
			keywords: ["warnings", "warning", "tokens", "threshold", "footer"],
			list: "warnings",
			control: {
				kind: "picker",
				pickerTitle: "Context Usage Warning",
				pickerDescription: "Footer token threshold for context usage warnings",
				getOptions: (record) =>
					(record.dynamicChoices ?? contextWarningChoices(config.warnings, record.accepted.value)).map(
						(choice) => ({
							value: choice,
							label: choice,
							description:
								choice === "off"
									? "Disable context usage warning in the footer"
									: `Warn in the footer at ${choice} context tokens`,
						}),
					),
			},
			read: ({ warnings }) => formatContextWarningTokens(normalizeContextWarningTokens(warnings.contextTokens)),
			write: (value) => callbacks.onWarningsChange({ contextTokens: parseContextWarningTokens(value) }),
		},
	);

	return defs.map((def) => {
		const initial = def.read(config);
		return {
			def,
			effective: initial,
			choiceBase: initial,
			issued: 0,
			accepted: { order: 0, value: initial },
			refused: false,
			checking: false,
			feedback: undefined,
			...(def.id === "context-tokens" ? { dynamicChoices: contextWarningChoices(config.warnings, initial) } : {}),
		};
	});
}
