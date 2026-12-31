import { type TerminalView, terminalView } from "./terminal-view.ts";
/**
 * Interactive mode for the coding agent: the TUI as a protocol client of the
 * host it reaches through its connector (client/conversation-connector.ts;
 * the volt CLI's `DaemonConnector` reaches daemon workers, `InProcessConnector`
 * a host in process), following its moves by reconnecting, and resuming after
 * a connection its host lost.
 * Its transcript and status (footer, indicators, alerts, plan, work,
 * extension UI) draw the store that follows the client, and their actions go
 * out as intents; its input (the editor, its keys, and the slash menu) and
 * its commands go out as the client's intents and queries (architecture
 * rewrite §10). What only the terminal has stays local: its display
 * settings, keybindings, themes, clipboard, and the daemon's control plane.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, ImageContent, SubscriptionUsageError } from "@hansjm10/volt-ai";
import {
	type AuthProvider,
	type BuiltinIntentName,
	type ClientQueuedInput,
	type ClientState,
	type ClientWorkItem,
	type ConversationInfo,
	emptyClientState,
	HOST_NOTICE_SOURCE,
	type HostPromptRequest,
	type HostRequest,
	type HostResponse,
	type HostSettingsValues,
	type IntentInput,
	type IntentOption,
	type LiveValue,
	type ProjectedEntry,
	type QueryResult,
	type ResourceDiagnostic,
	type ResourceSource,
	type Resources,
	type RpcCatalogModel,
	type RpcReviewEngine,
	type ScopedModel,
	type UiNodeFormField,
	type UiNodeStyledText,
	type WithdrawnInput,
} from "@hansjm10/volt-protocol";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	EditorComponent,
	Keybinding,
	LoaderIndicatorOptions,
	MarkdownTheme,
	OverlayHandle,
	ProgramResume,
	ProgramStatus,
	ProgramStatusBlockedKind,
	RenderSuspensionLease,
	SlashCommand,
	Terminal,
	TerminalProgress,
	TuiMainScreenRenderState,
	TuiMode,
} from "@hansjm10/volt-tui";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	createRenderFrame,
	fuzzyFilter,
	HStack,
	isKeyRelease,
	isKeyRepeat,
	isViewportTUI,
	Loader,
	Markdown,
	ProcessTerminal,
	probeImageBytes,
	renderStyledText,
	Spacer,
	sanitizeText,
	setKeybindings,
	styledTextToPlain,
	Text,
	TruncatedText,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
	type VirtualList,
	VStack,
} from "@hansjm10/volt-tui";
import chalk from "chalk";
import { spawn, spawnSync } from "child_process";
import {
	type ConversationConnector,
	connectThrough,
	readInProcessSettings,
} from "../../client/conversation-connector.ts";
import { answerHostPrompt, type HostPromptDialogs, type HostPromptOutcome } from "../../client/host-prompt.ts";
import {
	completeIntentCommand,
	formatIntentCommand,
	type IntentCommand,
	type IntentCommandInput,
	type IntentCommandValue,
	intentCommandFlagValue,
	intentCommandForm,
	intentCommandFormInput,
	parseIntentCommand,
	readCommandHints,
} from "../../client/intent-command.ts";
import {
	findReviewEngine,
	modelFieldOptions,
	type ReviewEngineStart,
	reviewEngineInput,
	reviewEngineModelFields,
	reviewEngineParameterNames,
	reviewEngineWord,
	reviewEngineWords,
	STANDARD_ENGINE_WORD,
	withReviewEngine,
	withReviewEngines,
} from "../../client/review-engine-command.ts";
import {
	APP_NAME,
	APP_TITLE,
	getAgentDir,
	getAuthPath,
	getDocsPath,
	getShareViewerUrl,
	VERSION,
} from "../../config.ts";
import type { ExtensionUIDialogOptions } from "../../core/extensions/index.ts";
import {
	ANTHROPIC_SUBSCRIPTION_AUTH_WARNING,
	MCP_JSON_ERROR,
	MODEL_NOT_RESTORED,
} from "../../core/host/host-notices.ts";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "../../core/http-dispatcher.ts";
import { type AppKeybinding, KeybindingsManager } from "../../core/keybindings.ts";
import { createCompactionSummaryMessage } from "../../core/messages.ts";
import { findExactModelReferenceMatch } from "../../core/model-resolver.ts";
import { DefaultPackageManager } from "../../core/package-manager.ts";
import { DEFAULT_PLANNING_STATE, type PlanningState, type PlanPhase, type PlanState } from "../../core/planning.ts";
import { resolveConversationProject } from "../../core/project-trust.ts";
import { describeFastModeChange } from "../../core/protocol/intents/state.ts";
import { BEDROCK_PROVIDER_ID } from "../../core/provider-auth.ts";
import { type GoalEnd, goalEnd, planReady, runOutcome } from "../../core/run-outcome.ts";
import { formatMissingSessionCwdPrompt } from "../../core/session-cwd.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";
import { isInstallTelemetryEnabled } from "../../core/telemetry.ts";
import {
	detectTerminalBackgroundTheme,
	getAvailableThemes,
	getCurrentThemeName,
	getEditorTheme,
	getMarkdownTheme,
	initTheme,
	loadThemeFromPath,
	onThemeChange,
	setRegisteredThemes,
	setTheme,
	stopThemeWatcher,
	type Theme,
	theme,
} from "../../core/theme/runtime.ts";
import type { ThemeColor } from "../../core/theme/types.ts";
import { formatDuration } from "../../core/tools/render-utils.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../core/trust-manager.ts";
import { escapedControl, stripTerminalControls } from "../../core/ui/ansi-tokens.ts";
import type { UserInputResponse } from "../../core/user-input.ts";
import { isPathUnderWorktreesRoot } from "../../daemon/worktree-manager.ts";
import { getChangelogPath, getNewEntries, normalizeChangelogLinks, parseChangelog } from "../../utils/changelog.ts";
import { copyToClipboard, readClipboardText } from "../../utils/clipboard.ts";
import { extensionForImageMimeType, readClipboardImage } from "../../utils/clipboard-image.ts";
import { programPath } from "../../utils/find-program.ts";
import { jsonFileErrorReason } from "../../utils/json.ts";
import { openBrowser } from "../../utils/open-browser.ts";
import { createPrivateTempDirectorySync, writePrivateNewFileSync } from "../../utils/private-files.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";
import { ensureTool } from "../../utils/tools-manager.ts";
import { checkForNewVoltVersion, type LatestVoltRelease } from "../../utils/version-check.ts";
import { getVoltUserAgent } from "../../utils/volt-user-agent.ts";
import { footerViewModel, shownWorkDirectory } from "./client/footer-model.ts";
import { type Delivery, type InputDiagnostic, type Interruptible, TuiInput } from "./client/input.ts";
import {
	entryTree,
	forkableMessages,
	isMissingCwd,
	lastAssistantText,
	type MoveOutcome,
	messageStats,
	sessionItem,
	TuiSessions,
} from "./client/session-commands.ts";
import { TranscriptRows } from "./client/transcript-rows.ts";
import { TranscriptView } from "./client/transcript-view.ts";
import { TuiCatalogs } from "./client/tui-catalogs.ts";
import { TuiStore, type TuiStoreChange } from "./client/tui-store.ts";
import { ConversationWork } from "./client/work-view.ts";
import { readCompactionOutcome } from "./compaction-outcome.ts";
import { ArminComponent } from "./components/armin.ts";
import { ComposerBorderAnimator } from "./components/art/composer-border.ts";
import { createWorkingSweep, workingSweepColor } from "./components/art/working-sweep.ts";
import { BorderedLoader } from "./components/bordered-loader.ts";
import { CompactionSummaryMessageComponent } from "./components/compaction-summary-message.ts";
import { CountdownTimer } from "./components/countdown-timer.ts";
import { CustomEditor } from "./components/custom-editor.ts";
import { DaxnutsComponent } from "./components/daxnuts.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { ExtensionEditorComponent } from "./components/extension-editor.ts";
import { ExtensionInputComponent } from "./components/extension-input.ts";
import { ExtensionSelectorComponent } from "./components/extension-selector.ts";
import { FittedDialog } from "./components/fitted-dialog.ts";
import { FooterComponent, type FooterViewModel } from "./components/footer.ts";
import { HostDialogComponent, HostFormDialogComponent } from "./components/host-request-dialog.ts";
import { type HotkeySection, HotkeysComponent } from "./components/hotkeys.ts";
import { ImageAttachmentStrip } from "./components/image-attachment-strip.ts";
import { collectLightboxImages, ImageLightbox } from "./components/image-lightbox.ts";
import {
	editorTopBorderLabelForState,
	formatKeyText,
	keyDisplayText,
	keyHint,
	keyText,
	PLAN_MODE_EDITOR_LABEL,
	rawKeyHint,
} from "./components/keybinding-hints.ts";
import { LoadingScreenComponent } from "./components/loading-screen.ts";
import { LoginDialogComponent } from "./components/login-dialog.ts";
import { StartupHeaderComponent } from "./components/logo.ts";
import { type ModelSelectorCatalog, ModelSelectorComponent } from "./components/model-selector.ts";
import { type AuthSelectorProvider, OAuthSelectorComponent } from "./components/oauth-selector.ts";
import { PlanInspectorComponent } from "./components/plan-inspector.ts";
import {
	DISCARD_DRAFT,
	type PlanDetailsAction,
	PlanDetailsComponent,
	PlanStatusComponent,
} from "./components/plan-status.ts";
import { QuestionView } from "./components/question-view.ts";
import { ResponsivePlanLayoutComponent } from "./components/responsive-plan-layout.ts";
import { type ReviewToolSelectorOption, ReviewToolsSelectorComponent } from "./components/review-tools-selector.ts";
import { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.ts";
import {
	OTHER_FOLDER_DELETE_REFUSAL,
	SessionSelectorComponent,
	type SessionSelectorItem,
} from "./components/session-selector.ts";
import { type SettingsConfig, type SettingsEdit, SettingsSelectorComponent } from "./components/settings-selector.ts";
import { StreamingRenderCoalescer } from "./components/streaming-render-coalescer.ts";
import { SubagentPicker, WorkEditorContainer } from "./components/subagent-picker.ts";
import { ThinkingLevelPicker } from "./components/thinking-level-picker.ts";
import { TranscriptViewerBar } from "./components/transcript-viewer-bar.ts";
import { TreeSelectorComponent } from "./components/tree-selector.ts";
import { TrustSelectorComponent } from "./components/trust-selector.ts";
import { promptUserInput, type UserInputDialogFactory } from "./components/user-input-dialog.ts";
import { UserMessageSelectorComponent } from "./components/user-message-selector.ts";
import { VoltAnnouncementComponent } from "./components/volt-announcement.ts";
import {
	semanticWorkGroups,
	WorkInspector,
	type WorkItemView,
	workStateLabel,
	workToCancel,
} from "./components/work-inspector.ts";
import { queuedWorkNoticeLine, workOutcomeLine } from "./components/work-notice.ts";
import { WorkStatus, WorkTabStatus } from "./components/work-status.ts";
import { MAIN_WORK_TAB, WorkTabStrip } from "./components/work-tab-strip.ts";
import { WorkTabBar, WorkTabView } from "./components/work-tab-view.ts";
import type { ConversationPresenter, SelectorFactory } from "./conversation-presenter.ts";
import {
	type DraftImageAttachment,
	DraftImageStore,
	type DroppedImageFile,
	probeDraftAttachmentDimensions,
	resolveDroppedImageFiles,
} from "./draft-image-attachments.ts";
import { withEditorCompletions } from "./editor-completions.ts";
import { ExtensionShortcutBindings } from "./extension-shortcuts.ts";
import { editInExternalEditor, externalEditorCommand } from "./external-editor.ts";
import { type LiveViewHost, TUI_HOST_REQUESTS, TuiLiveView } from "./live-view.ts";
import { PackageCommands } from "./package-commands.ts";
import { programResumeOf, resumeCommandOf } from "./program-resume.ts";
import {
	blockedKindOf,
	PROGRAM_STATUS_APP,
	type ProgramStatusOutcome,
	programStatus,
	programStatusOutcome,
	terminalProgressOf,
	workRunOutcome,
} from "./program-status.ts";
import {
	collectPromptImageAttachments,
	MAX_PROMPT_IMAGE_ATTACHMENTS,
	mayAttachImages,
} from "./prompt-image-attachments.ts";
import { terminalTitle } from "./terminal-title.ts";
import { createClientIntentSink } from "./ui-node/intents.ts";
import { PanelFocus, UiPanels } from "./ui-node/panels.ts";
import { TUI_SEMANTIC_THEME } from "./ui-node/semantic-theme.ts";
import type { ToolCardWork } from "./ui-node/tool-card.ts";
import { type DaemonWorktreeControl, openDaemonWorktreeControl } from "./worktree-control.ts";

/** Interface for components that can be expanded/collapsed */
interface Expandable {
	setExpanded(expanded: boolean): void;
}

function isExpandable(obj: unknown): obj is Expandable {
	return typeof obj === "object" && obj !== null && "setExpanded" in obj && typeof obj.setExpanded === "function";
}

class ExpandableText extends Text implements Expandable {
	private readonly getCollapsedText: () => string;
	private readonly getExpandedText: () => string;

	constructor(
		getCollapsedText: () => string,
		getExpandedText: () => string,
		expanded = false,
		paddingX = 0,
		paddingY = 0,
	) {
		super(expanded ? getExpandedText() : getCollapsedText(), paddingX, paddingY);
		this.getCollapsedText = getCollapsedText;
		this.getExpandedText = getExpandedText;
	}

	setExpanded(expanded: boolean): void {
		this.setText(expanded ? this.getExpandedText() : this.getCollapsedText());
	}
}

type PhaseValue = Extract<LiveValue, { kind: "phase" }>;

/** A problem loading resources, as the resources listing shows it. */
type LoadDiagnostic = Omit<ResourceDiagnostic, "resource">;

/** A TUI dialog's options; a `live` dialog is closed by the live view, not by an extension UI reset. */
type TuiDialogOptions = ExtensionUIDialogOptions & {
	live?: boolean;
	/** The input is a secret, such as an API key: masked, and kept out of any history. */
	secret?: boolean;
	/** A selector that can show while the user types: keys typed as it appears do not answer it. */
	guardTyping?: boolean;
};

/** How long a selector guarding against typing ignores what is typed after it shows. */
export const OPEN_QUESTION_TYPING_GUARD_MS = 500;

/** The sign-in dialog of a provider login: the `provider_auth` requests the host asks show in it. */
interface SignInView {
	readonly dialog: LoginDialogComponent;
	/** The view and focus it replaced. */
	readonly restore: { view: ActiveViewDescriptor; focus: Component | null };
	/** How many requests it showed: a request that ended closes it only while it shows the newest. */
	shown: number;
	/** Answers the request it shows as cancelled: Escape cancels the sign-in. */
	cancel?: () => void;
}

interface ActiveViewDescriptor {
	regularComponents: readonly Component[];
	fullscreenRoot: Component;
}

/**
 * Where the TUI reads its own settings: the directory a conversation loads its project from (its cwd, or for a
 * pull request review checkout the repository in its workspace), its project trust, and the settings profile.
 */
export interface TuiSettingsScope {
	readonly cwd: string;
	readonly projectTrusted: boolean;
	readonly profile?: string;
}

/** The trust path can differ from the directory a worktree loads its resources from. */
interface ResolvedSettingsScope extends TuiSettingsScope {
	readonly trustPath: string | undefined;
}

interface SettingsCheck {
	reason: "settings" | "resources" | "move" | "reconnect" | "offline";
	readonly done: PromiseWithResolvers<void>;
}

interface ConversationDisplayOptions {
	readonly afresh: boolean;
	/** A move draws the transcript before the host confirms the destination's project trust. */
	readonly scope?: ResolvedSettingsScope | undefined;
}

const SAVED_TRUST_GUIDANCE =
	"This conversation keeps its current trust while its worker holds it open, even if you quit and reattach.\n" +
	"For a fresh conversation, run volt in this project without resuming.\n" +
	"For a saved conversation, detach all clients and wait for the worker to release it (normally after 30 idle minutes with no work running). Then run volt -r from your shell to reopen it.\n" +
	"If trust selects a different sessionDir, add --session-dir <original-directory> to use the original store.\n" +
	"In either case, Volt checks trust again. It uses the saved decision when trust is needed and no override or extension decides first.";

const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN"]);

function isDeadTerminalError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) {
		return false;
	}
	const code = (error as NodeJS.ErrnoException).code;
	return code !== undefined && DEAD_TERMINAL_ERROR_CODES.has(code);
}

const PLAN_COMPLETE_STATUS = "Plan complete · /plan-details to view";
const TURN_DONE_ALERT_BUSY_RETRY_MS = 250;
/** Idle time after settlement before the transcript records when work finished. */
const WORK_SUMMARY_IDLE_MS = 60_000;
const OUTPUT_FLUSH_TIMEOUT_MS = 1000;
/** How long the loading screen shows at least: until the bolt's first snap has joined its halves and rested. */
const LOADING_MIN_VISIBLE_MS = 1100;
/**
 * How long a move holds rendering before the loading screen shows over it: longer than an ordinary one takes, which the
 * screen would hold up for as long as it shows at least.
 */
const OPENING_SCREEN_DELAY_MS = 1000;
/** What the status says of a move the user gave up, by the intent that made it. */
const GIVEN_UP_MOVES = new Map<string, string>([
	["switch_session", "Resume cancelled"],
	["fork", "Fork cancelled"],
	["clone", "Clone cancelled"],
	["import_session", "Import cancelled"],
] satisfies ReadonlyArray<readonly [BuiltinIntentName, string]>);
/** How long a quit that stops a turn or a goal waits for the running turn to settle before the TUI quits anyway. */
const STOP_TURN_WAIT_MS = 60_000;
/**
 * How long the TUI's client waits for an intent's or query's answer: as long
 * as a timer lasts. Its host runs in this process, and an intent answers when
 * it ran, which takes as long as a shell command runs or the user takes to
 * answer an extension command's dialog.
 */
const TUI_REQUEST_TIMEOUT_MS = 2_147_483_647;
/** Width of fullscreen's panel sidebar, in columns. */
const PANEL_SIDEBAR_COLUMNS = 40;
/** Narrowest terminal that shows the panel sidebar; narrower ones show sidebar panels above the editor. */
const PANEL_SIDEBAR_MIN_TERMINAL_COLUMNS = 100;

/** The review options the `/review` launcher remembers besides an engine's own: focus and scope follow the target. */
const REMEMBERED_REVIEW_OPTIONS: readonly string[] = ["effort", "includeOptional", "scopeMode"];
/** The launcher's review model option that leaves `reviewModel` unset: reviews use the conversation's model. */
const SESSION_MODEL_OPTION = "session";
/** The launcher's verifier model option that leaves `reviewVerifierModel` unset: reviews verify with the review model. */
const REVIEW_MODEL_OPTION = "review";

/** The review models the host's settings name; null where a review falls back. */
interface ReviewModels {
	readonly reviewModel: string | null;
	readonly reviewVerifierModel: string | null;
}

/** Local wall-clock time, e.g. "3:42 PM". */
function formatClockTime(ms: number): string {
	return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** An error's message, for the TUI's messages. */
function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function quoteIfNeeded(value: string): string {
	if (value.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(value)) {
		return value;
	}
	const visible = value.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, escapedControl);
	return `'${visible.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command that resumes the conversation `info` describes in the settings
 * profile `profile`, when its log is stored and stdout is a terminal.
 */
export function formatResumeCommand(info: ConversationInfo, profile?: string): string | undefined {
	if (!terminalView() && !process.stdout.isTTY) return undefined;
	const resume = resumeCommandOf(info, profile);
	if (!resume) return undefined;
	// A worker can still report the old folder after a rename. Only the picker can resume it from here.
	const missing = resume.differentDirectory && !fs.existsSync(resume.cwd);
	const argv = missing ? [APP_NAME, "-r", ...resume.options] : resume.argv;
	const command = argv.map(quoteIfNeeded).join(" ");
	const shell =
		process.platform === "win32" && (resume.differentDirectory || command.includes("'")) ? "in Git Bash, " : "";
	if (missing) {
		// A quoted search also matches IDs too short for the picker's prefix search.
		const key = keyDisplayText("tui.input.tab");
		return `${shell}from the current folder, run ${command} — switch to All${key ? ` (${key})` : ""} and search for "${quoteIfNeeded(info.id)}" (include the quotes).`;
	}
	const from = resume.differentDirectory ? `from ${quoteIfNeeded(resume.cwd)}, ` : "";
	return from || shell ? `${shell}${from}run ${command}` : command;
}

/**
 * The models a scope limits the model cycle to, from the `models` catalog:
 * none when the cycle steps through every selectable model, in order.
 */
function scopedModels(models: readonly RpcCatalogModel[], cycleScope: readonly ScopedModel[]): readonly ScopedModel[] {
	const unscoped =
		cycleScope.length === models.length &&
		cycleScope.every(
			(scoped, index) =>
				scoped.thinkingLevel === undefined &&
				scoped.provider === models[index]?.provider &&
				scoped.modelId === models[index]?.id,
		);
	return unscoped ? [] : cycleScope;
}

/**
 * Options for InteractiveMode initialization.
 */
export interface InteractiveModeOptions {
	/**
	 * Where the TUI reads its own settings until its client says where the
	 * conversation runs and how its host decided its project trust
	 * (`conversation_info`): the startup conversation's project directory, the
	 * trust known before it opened, and the settings profile. By default the
	 * process's cwd, untrusted, without a profile.
	 */
	settingsScope?: TuiSettingsScope;
	/** A name for the conversation the TUI opens (`--name`). */
	sessionName?: string;
	/** Cwd to trust after reload if it gained a .volt directory during this implicitly trusted session. */
	autoTrustOnReloadCwd?: string;
	/** Initial message to send on startup (can include @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Additional messages to send after the initial message */
	initialMessages?: string[];
	/** Force verbose startup (overrides quietStartup setting) */
	verbose?: boolean;
	/** TUI layout mode for this invocation. */
	tuiMode?: TuiMode;
	/**
	 * The terminal's Program Resume (OSC 7577) token: with it, the TUI reports
	 * the command that resumes its conversation. Never written anywhere.
	 */
	programResumeToken?: string;
}

interface InteractiveTuiOptions {
	tuiMode: TuiMode;
	showHardwareCursor: boolean;
	logDirectory: string;
	terminal?: Terminal;
	onRightClickPaste?: () => void;
}

/** Construct the requested interactive renderer over a shared terminal. */
export function createInteractiveTui(options: InteractiveTuiOptions): TuiMainScreen | TuiAltScreen {
	const terminal = options.terminal ?? new ProcessTerminal();
	if (options.tuiMode === "fullscreen") {
		const styleSearchMatch = (text: string) => theme.bg("searchMatchBg", theme.fg("searchMatchText", text));
		const tui: TuiAltScreen = new TuiAltScreen(terminal, options.showHardwareCursor, options.logDirectory, {
			searchMatchStyle: (text) => theme.underline(styleSearchMatch(text)),
			searchCurrentMatchStyle: (text) => theme.bold(theme.inverse(styleSearchMatch(text))),
			openUrl: (url) => {
				// Link targets come from rendered transcript content, which model and tool output
				// control, and platform openers also launch file:, smb:, and custom scheme handlers.
				const target = URL.parse(url);
				if (target?.protocol === "https:" || target?.protocol === "http:") openBrowser(target.href);
				else tui.flash("Link not opened: only http and https links open", 3000);
			},
			onRightClickPaste: options.onRightClickPaste,
			copySelection: async (text) => {
				try {
					await copyToClipboard(text);
					return true;
				} catch {
					return false;
				}
			},
		});
		return tui;
	}
	return new TuiMainScreen(terminal, options.showHardwareCursor, options.logDirectory);
}

/** Stable TUI reference used by components while the concrete renderer changes. */
export function createInteractiveTuiReference(getTui: () => TUI): TUI {
	return new Proxy({} as TUI, {
		get: (_target, property) => {
			const tui = getTui();
			const value = Reflect.get(tui, property, tui);
			if (typeof value !== "function") return value;
			let methodTui = tui;
			let method = value;
			return (...args: unknown[]) => {
				const currentTui = getTui();
				if (currentTui !== methodTui) {
					const currentMethod = Reflect.get(currentTui, property, currentTui);
					if (typeof currentMethod !== "function") {
						throw new TypeError(`TUI property ${String(property)} is not callable`);
					}
					methodTui = currentTui;
					method = currentMethod;
				}
				return Reflect.apply(method, methodTui, args);
			};
		},
		set: (_target, property, value) => {
			const tui = getTui();
			return Reflect.set(tui, property, value, tui);
		},
		has: (_target, property) => Reflect.has(getTui(), property),
		getPrototypeOf: () => Reflect.getPrototypeOf(getTui()),
	});
}

/** Show `component` alone in `slot`, over all the height the slot has. */
function fillSlot(slot: VStack, component: Component): void {
	slot.clear();
	slot.addChild(component, { basis: 0, grow: 1, shrink: 1, minSize: 0 });
}

export class InteractiveMode {
	/** What the TUI connects its client through: how it reaches the conversations of its host. */
	private readonly connector: ConversationConnector;
	/** What the TUI's protocol client holds of the conversation it shows: the fold of its log and its live lane. */
	private readonly store = new TuiStore();
	/** The store's transcript in the chat: messages, tool calls as the host presents them, and what streams. */
	private readonly transcript: TranscriptView;
	/** What the editor, the TUI's keys, and the slash menu send through the TUI's client. */
	private readonly input = new TuiInput(this.store);
	/** What the TUI could not bind or list as the catalog asks: shortcuts and commands its own keys and commands take. */
	private inputDiagnostics: readonly InputDiagnostic[] = [];
	/** What the session commands send through the TUI's client, and read of the conversation from the store. */
	private readonly sessions = new TuiSessions(this.store);
	/** What the TUI's commands show in the conversation: notices, text, dialogs, and selectors. */
	private readonly presenter: ConversationPresenter = {
		showStatus: (message) => this.showStatus(message),
		showWarning: (message) => this.showWarning(message),
		showError: (message) => this.showError(message),
		showText: (text) => {
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new Text(text, 1, 0));
			this.ui.requestRender();
		},
		select: (title, options) => this.showExtensionSelector(title, options),
		confirm: (title, message) => this.showExtensionConfirm(title, message),
		input: (title, placeholder) => this.showExtensionInput(title, placeholder),
		showSelector: (create) => this.showSelector(create),
		requestRender: () => this.ui.requestRender(),
	};
	/** The `/store` and `/extensions` commands, acting on the conversation the TUI shows. */
	private readonly packageCommands = new PackageCommands({
		presenter: this.presenter,
		connected: () => this.clientConnected.promise,
		client: () => this.store.client,
		settings: () => this.settingsManager,
		cwd: () => this.settingsScope.cwd,
		reload: () => this.handleReloadCommand(),
	});
	/** The resources the conversation loaded, as the `resources` query answered at startup and after a reload. */
	private resources: Resources | undefined;
	/** The TUI's client connected: the store's conversation shows from then on. */
	private connected = false;
	/** Settles once the TUI's client connected: what the user sends before then waits for it. */
	private readonly clientConnected = Promise.withResolvers<void>();
	/** Why the conversation the TUI shows lost its log, as its host reported it. */
	private lostCause: Error | undefined;
	/** The live state of the conversation the TUI shows: extension panels and title, notices, dialogs, and approvals. */
	private readonly liveView: TuiLiveView;
	/**
	 * Notices that arrived during a reload, which draws the chat afresh: they show below the transcript after that. None
	 * are held otherwise.
	 */
	private heldNotices: Parameters<LiveViewHost["notify"]>[] | undefined;
	/**
	 * How many rows the chat had when a conversation began to open, none at start: what is said from then on goes below
	 * its history. Undefined once it shows.
	 */
	private rowsBeforeOpening: number | undefined = 0;
	/**
	 * What the user was shown of what the conversation the TUI shows reported, so the next one does not repeat it: load
	 * problems, as JSON, and the texts of the host's notices.
	 */
	private reported = new Set<string>();
	private renderer: TuiMainScreen | TuiAltScreen;
	private ui: TUI;
	private mainScreenRenderState: TuiMainScreenRenderState | undefined;
	private sessionRenderSuspension: RenderSuspensionLease | undefined;
	/** The transcript's rows: regular mode renders them all, fullscreen through a virtualized list. */
	private chatContainer: TranscriptRows;
	/** Below the chat: shell commands run while a turn holds the conversation, then the queued input. */
	private pendingMessagesContainer: Container;
	/** Shell commands run while a turn holds the conversation, until their entries commit. */
	private readonly pendingShellRows = new Container();
	/** The input queued for the next turn. */
	private readonly queueContainer = new Container();
	/** The client fold's queue the queued input shows. */
	private shownQueue: readonly ClientQueuedInput[] | undefined;
	private statusContainer: Container;
	/** The work of the conversation the TUI shows, for the footer's work line, tool calls, and the work inspector. */
	private readonly work: ConversationWork;
	/** The catalogs the footer and title read: models, settings, and where the conversation's log lives. */
	private readonly catalogs: TuiCatalogs;
	/** The run phase the status shows, as the store held it when the status last followed it. */
	private shownPhase: PhaseValue | undefined;
	/** The client fold the status last followed. */
	private shownFold: ClientState | undefined;
	/** The title an extension set; the TUI's own shows without one. */
	private extensionTitle: string | undefined;
	/** The title the TUI wrote last, its own or an extension's. */
	private writtenTitle: string | undefined;
	private workStatus: WorkStatus;
	private planStatusContainer: Container;
	private planDetailsContainer: Container;
	private footerContainer: Container;
	/** Fullscreen's transcript: the header and the transcript's rows, laid out as a virtualized list. */
	private fullscreenTranscript: VirtualList;
	private fullscreenFlexibleSlot: VStack;
	private fullscreenConversationRoot: VStack;
	private conversationView: ActiveViewDescriptor;
	private activeView: ActiveViewDescriptor;
	/** The transcript viewer `/transcript` opened from regular mode, with the view and focus it returns to. */
	private transcriptViewer:
		| { readonly returnView: ActiveViewDescriptor; readonly returnFocus: Component | null }
		| undefined;
	/** The full-screen loading animation: while the TUI starts, moves for long or to a new session, or reloads. */
	private readonly loadingScreen: LoadingScreenComponent;
	private readonly loadingView: ActiveViewDescriptor;
	/** The load the loading screen shows for, with when it showed: none while it does not show. */
	private loading: { readonly since: number } | undefined;
	/** The load that covers a move which takes long (`showOpeningScreen`), and what ends it: once, when the move ends. */
	private opening: { readonly load: object; readonly end: () => Promise<void>; ending: boolean } | undefined;
	/** Shows the opening screen once a move held rendering for long. */
	private openingTimer: ReturnType<typeof setTimeout> | undefined;
	/** When the client began to move, until a conversation shows, be it the one it left. */
	private movingSince: number | undefined;
	/** Gives the client's move up and leads it back: none while it does not move, once the target is open, and on the way back. */
	private giveUpMove: (() => void) | undefined;
	/** The lines sent while the client moves, in order: they go to the target once it shows, else back to the editor. */
	private readonly heldLines: Array<{ readonly text: string }> = [];
	private planStatus: PlanStatusComponent;
	private planDetails: PlanDetailsComponent | undefined;
	private planInspector: PlanInspectorComponent;
	private planActionPending = false;
	private mainView: ResponsivePlanLayoutComponent;
	private planPaneReturnFocus: Component | undefined;
	/** Whether the editor's border says that the plan panel has no row: until the next key, a row, or the panel closes. */
	private planHasNoRoom = false;
	private planPaneInputUnsubscribe: (() => void) | undefined;
	private globalInputUnsubscribe: (() => void) | undefined;
	private readyPlanFocusKey: string | undefined;
	/** Last observed plan identity/phase, used to announce live completion once. */
	private lastObservedPlan: { id: string; phase: PlanPhase } | undefined;
	/** Completed plans stay in the client fold but are only shown on request. */
	private revealedCompletedPlanId: string | undefined;
	private defaultEditor: CustomEditor;
	private editor: EditorComponent;
	private readonly composerBorder: ComposerBorderAnimator;
	private fdPath: string | undefined;
	private editorContainer: WorkEditorContainer;
	private footer: FooterComponent;
	// Stored so the same manager can be injected into the editor, selectors, and dialogs.
	private keybindings: KeybindingsManager;
	private version: string;
	private isInitialized = false;
	private loadingAnimation: Loader | undefined = undefined;
	private turnStartedAt: number | undefined = undefined;
	private workingElapsedTimer: ReturnType<typeof setInterval> | undefined = undefined;
	/** Current operation, summarized in the transcript once the session stays idle. */
	private workSummary: { startedAt: number; aborted: boolean } | undefined = undefined;
	private workSummaryTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	private promptCacheAlertTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	private promptCacheAlertAt: number | undefined = undefined;

	private lastSigintTime = 0;
	private lastEscapeTime = 0;
	private changelogMarkdown: string | undefined = undefined;
	private startupNoticesShown = false;
	/** The review engines the host offered the last time they were read, by the client that read them. */
	private reviewEnginesRead:
		| { readonly client: object; readonly at: number; readonly engines: Promise<RpcReviewEngine[]> }
		| undefined;

	// Status line tracking (for mutating immediately-sequential status updates)
	private lastStatusSpacer: Spacer | undefined = undefined;
	private lastStatusText: Text | undefined = undefined;

	/** What the rows of tool calls that started work show of it, by tool call id: a row whose work changed draws again. */
	private workRows: ReadonlyMap<string, string> = new Map();
	/** Draws the tool call rows whose work changed at most every streaming render interval. */
	private readonly workRowsCoalescer = new StreamingRenderCoalescer<void>(() => this.showToolCallWork());
	/** Ticks the elapsed time of the running work tool call rows show. */
	private workTicker: ReturnType<typeof setInterval> | undefined;
	private workInspector: WorkInspector | undefined;
	private workOverlay: OverlayHandle | undefined;
	private subagentOverlay: OverlayHandle | undefined;
	private thinkingOverlay: OverlayHandle | undefined;
	private dismissWorkInspector: (() => void) | undefined;
	private imageLightbox: ImageLightbox | undefined;
	private imageLightboxOverlay: OverlayHandle | undefined;
	private dismissImageLightbox: (() => void) | undefined;
	private readonly draftImages = new DraftImageStore();
	private readonly imageAttachmentStrip: ImageAttachmentStrip;
	/** Fullscreen's tabs of open work and the selected tab, above the editor. */
	private readonly workTabStrip = new WorkTabStrip({
		source: () => this.work,
		activeTab: () => this.workTab?.workId ?? MAIN_WORK_TAB,
		editor: () => this.editorContainer,
		requestRender: () => this.ui.requestRender(),
		onSelect: (tabId) => this.selectWorkTab(tabId),
		onOpenInspector: () => this.showWorkInspector(),
	});
	/** The work tab shown in place of the transcript, with its bar in place of the editor; undefined on `Main`. */
	private workTab: WorkTabView | undefined;
	/** The tabs visited since their pills showed, by work id: a tab returned to shows where it was scrolled to. */
	private readonly workTabViews = new Map<string, WorkTabView>();
	private readonly workTabBar = new WorkTabBar({
		pill: () => this.workTab && this.workPill(this.workTab.workId),
		following: () => this.workTab?.list.isFollowingEnd === true,
		cancelId: () => this.workTabCancelId(),
		onClose: () => this.showMainTab(),
		onCancel: (workId) => this.cancelWorkInTab(workId),
		onDetail: () => this.showWorkInspector(this.workTab?.workId),
		onToggleFollow: () => this.workTab?.toggleFollow(),
		onNextTab: () => {
			const next = this.nextWorkTab();
			if (next !== undefined) this.selectWorkTab(next);
		},
	});
	private unsubscribeWorkSource: (() => void) | undefined;

	// Tool output expansion state
	private toolOutputExpanded = false;

	// Thinking block visibility state
	private hideThinkingBlock = false;

	/** `app.turns.expand` shows finished turns expanded, though fullscreen collapses them. */
	private finishedTurnsExpanded = false;

	private signalCleanupHandlers: Array<() => void> = [];
	private scratchDirectories = new Set<string>();
	/** Only the files this terminal pasted can attach without delimiters, including when text comes back to the editor. */
	private readonly pastedImagePaths = new Set<string>();
	private lspTraceScratchDirectory: string | undefined;
	/** Whether `/lsp trace` traces language server traffic. */
	private lspTracing = false;

	// Track editor modes that affect the border treatment and label.
	private isBashMode = false;
	private editorHasText = false;

	// The compaction and retry indicators.
	private autoCompactionLoader: Loader | undefined = undefined;
	private retryLoader: Loader | undefined = undefined;
	/** The indicator of a branch summary `/tree` runs. */
	private branchSummaryLoader: Loader | undefined = undefined;
	private retryCountdown: CountdownTimer | undefined = undefined;
	/** The attempt start the retry indicator counts down to. */
	private retryShownFor: number | undefined;

	// Program status (OSC 7501) and its progress state (OSC 9;4)
	/** The host requests the TUI shows that wait on the user, one entry each. */
	private readonly blockedRequests = new Set<{ readonly kind: ProgramStatusBlockedKind }>();
	/** How the last run of the shown conversation ended while it showed; cleared when a run or compaction starts. */
	private runOutcome: ProgramStatusOutcome | undefined;
	/** The conversation `runOutcome` belongs to. */
	private runOutcomeConversation: string | undefined;
	/** The newest work finish of the shown conversation that `runOutcome` took account of, by its ordinal. */
	private workFinishedOrdinal = 0;
	/** How the run whose findings the TUI opens ended: the conversation they open in starts with it. */
	private openingRunOutcome: ProgramStatusOutcome | undefined;
	/** The status computed while a conversation last showed, blocked aside: it stands while none shows. */
	private heldProgramStatus: ProgramStatus | undefined;
	/** The status the TUI reports now, handed to each renderer it starts. */
	private reportedProgramStatus: ProgramStatus | undefined;
	/** The status computed last, reported or not: the terminal title marks it. */
	private titleStatus: ProgramStatus | undefined;
	/** The progress state the TUI shows now, handed to each renderer it starts. */
	private reportedTerminalProgress: TerminalProgress | undefined;
	/** What the TUI reports as it stops: nothing (a clear) when it quits, an error when it fails. */
	private exitProgramStatus: ProgramStatus | undefined;
	/** The exit status was reported: nothing changes it anymore. */
	private programStatusFinal = false;

	// Program resume (OSC 7577)
	/** The resume command the TUI reports now, handed to each renderer it starts. */
	private reportedProgramResume: ProgramResume | undefined;
	/** The TUI quit and cleared its resume command: nothing reports it again. */
	private programResumeFinal = false;

	// Working directory (OSC 7)
	/** The directory the TUI reports now, handed to each renderer it starts. */
	private reportedWorkingDirectory: string | undefined;

	// Shutdown state
	private shutdownRequested = false;
	private turnDoneAlertTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	/** The goal last active in the shown conversation, until its end was taken account of ({@link followGoal}). */
	private followedGoal: string | undefined;

	/** The conversation the TUI shows lost its log, and the TUI is exiting. */
	private endingLostSession = false;
	/**
	 * Set once the user explicitly picks a theme this session; daemon
	 * theme_snapshot broadcasts and extensions' `set_theme` directives then
	 * stop applying (local explicit choice wins).
	 */
	private localThemeOverride = false;
	/** The theme an extension last asked the TUI to show (`set_theme`), shown unless the user picked one here. */
	private extensionTheme: string | undefined;
	/** Confirmation belongs to the work that was active when the warning appeared. */
	private quitConfirmation: { warnedAt: number; activity: string } | undefined;

	// Extension UI state
	private extensionSelector: ExtensionSelectorComponent | undefined = undefined;
	private extensionInput: ExtensionInputComponent | undefined = undefined;
	private extensionInputRestore: { view: ActiveViewDescriptor; focus: Component | null } | undefined;
	private extensionEditor: ExtensionEditorComponent | undefined = undefined;
	private extensionEditorRestore: { view: ActiveViewDescriptor; focus: Component | null } | undefined;
	/**
	 * Dismiss callbacks of pending extension dialogs, in opening order. Each
	 * settles its dialog once. The live view closes the dialogs it shows itself.
	 */
	private readonly pendingExtensionDialogs = new Set<() => void>();

	/** The rows above and below the editor: a blank line, then the panels above it; the panels below it. */
	private widgetContainerAbove!: Container;
	private widgetContainerBelow!: Container;
	/** Extension panels: above and below the editor, and in fullscreen's sidebar. */
	private readonly panels: UiPanels;
	/** Keyboard focus in the panels' actions, forms, and trees; Tab from an empty editor enters it. */
	private readonly panelFocus = new PanelFocus(() => this.leavePanels());
	/** The keybinding-table entries of the extensions' shortcuts. */
	private readonly extensionShortcuts: ExtensionShortcutBindings;

	// Header container that holds the header
	private headerContainer: Container;

	// The header (logo + keybinding hints + changelog)
	private builtInHeader: Component | undefined = undefined;

	private readonly view: TerminalView | undefined = terminalView();
	private options: InteractiveModeOptions;
	private readonly onRightClickPaste = (): void => {
		void this.handleRightClickPaste();
	};
	private autoTrustOnReloadCwd: string | undefined;
	/** The provider login `/login` runs, by provider id and name. */
	private signIn: { provider: string; name: string } | undefined;
	/** The sign-in dialog shown while a provider login waits for the user. */
	private signInView: SignInView | undefined;

	/**
	 * The TUI's own settings (D3): the display settings only the TUI reads,
	 * which it reads and writes itself in the settings files of the
	 * conversation it shows. The settings the host reads change through the
	 * host's intents.
	 */
	private settingsManager: SettingsManager;
	private settingsOpening = 0;
	/** Escape ends an opening, but only a change of destination invalidates its outstanding edits. */
	private settingsGeneration = 0;
	private settingsModel: ClientState["model"] = null;
	private settingsView:
		| { selector: SettingsSelectorComponent; themes: string[]; dismiss(): void; retired: boolean }
		| undefined;
	private settingsCheck: SettingsCheck | undefined;
	private settingsUnverified = false;
	private pendingWarningWrite: { inScope(): boolean; write: Promise<void> } | undefined;
	/** Only a newer edit of the same setting supersedes a pending choice or its feedback, not reopening. */
	private readonly latestSettingsEdits = new Map<string, symbol>();
	/** Where the TUI's settings were read: the conversation's cwd, project trust, and settings profile. */
	private settingsScope: TuiSettingsScope;
	/** A move can draw this warning before the destination's trust is known. */
	private trustWarning: { spacer: Spacer | undefined; text: Text } | undefined;
	/**
	 * What the TUI waits for from its host, shown in the status area: an
	 * open's progress (the daemon starting, a worker starting), and a lost
	 * connection it resumes.
	 */
	private hostWait: { open?: string; reconnect?: string } = {};
	private hostWaitLoader: { loader: Loader; startedAt: number; timer: ReturnType<typeof setInterval> } | undefined;
	/** What the user left to run on after the TUI quits (D6). */
	private leftRunning: "turn" | "goal" | undefined;

	constructor(connector: ConversationConnector, options: InteractiveModeOptions = {}) {
		this.connector = connector;
		this.settingsScope = options.settingsScope ?? { cwd: process.cwd(), projectTrusted: false };
		this.settingsManager = this.createDisplaySettings(this.settingsScope);
		this.liveView = this.createLiveView();
		const tuiMode = options.tuiMode ?? this.settingsManager.getTuiMode();
		this.options = { ...options, tuiMode };
		this.autoTrustOnReloadCwd = options.autoTrustOnReloadCwd;
		this.version = VERSION;
		this.renderer = createInteractiveTui({
			terminal: this.view?.terminal,
			tuiMode,
			showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
			logDirectory: getAgentDir(),
			onRightClickPaste: this.onRightClickPaste,
		});
		const ui = createInteractiveTuiReference(() => this.renderer);
		const setFocus: TUI["setFocus"] = (component) => {
			// Host loaders can restore focus without changing views. Never leave their input behind the work inspector or a
			// work tab.
			if (component !== this.workInspector && component !== this.workTabBar) this.leaveWorkViews();
			ui.setFocus(component);
		};
		this.ui = new Proxy(ui, {
			get: (target, property, receiver) =>
				property === "setFocus" ? setFocus : Reflect.get(target, property, receiver),
		});
		this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
		this.headerContainer = new Container();
		this.chatContainer = new TranscriptRows(
			this.headerContainer,
			{
				follow: "end",
				primary: true,
				scrollbar: this.settingsManager.getFullscreenScrollbar(),
				scrollbarStyle: (text) => theme.bg("scrollbarThumb", text),
			},
			{
				replayLines: () => this.settingsManager.getScrollbackReplayLines(),
				replayNotice: (width) =>
					new Text(
						theme.fg("dim", "Earlier messages are not in the terminal's scrollback: /transcript shows them all."),
						1,
						0,
					).render(width),
				headerFinal: () => !this.canAnimateStartupHeader(),
			},
		);
		this.pendingMessagesContainer = new Container();
		this.pendingMessagesContainer.addChild(this.pendingShellRows);
		this.pendingMessagesContainer.addChild(this.queueContainer);
		this.statusContainer = new Container();
		this.work = new ConversationWork({ client: () => this.store.client, holder: this.store });
		this.workStatus = new WorkStatus(() => this.work, { terminalRows: () => this.ui.terminal.rows });
		this.planStatusContainer = new Container();
		this.planDetailsContainer = new Container();
		this.widgetContainerAbove = new Container();
		this.widgetContainerBelow = new Container();
		this.transcript = new TranscriptView(this.store, this.chatContainer, {
			ui: this.ui,
			markdownTheme: () => this.getMarkdownThemeWithSettings(),
			hideThinkingBlock: () => this.hideThinkingBlock,
			toolsExpanded: () => this.toolOutputExpanded,
			showImages: () => this.settingsManager.getShowImages(),
			imageWidthCells: () => this.settingsManager.getImageWidthCells(),
			toolCallWork: (toolCallId) => this.toolCallWork(toolCallId),
			pendingShellRows: this.pendingShellRows,
			workNoticeShown: () => this.updatePendingMessagesDisplay(),
			collapseFinishedTurns: () => this.settingsManager.getCollapseFinishedTurns() && !this.finishedTurnsExpanded,
			toggleTurns: () => this.toggleFinishedTurns(),
		});
		this.catalogs = new TuiCatalogs(this.store, () => {
			this.updateTerminalTitle();
			this.syncProgramResume();
			this.syncWorkingDirectory();
			this.ui.requestRender();
		});
		this.store.subscribe((change) => this.onStoreChange(change));
		this.footerContainer = new Container();
		this.keybindings = KeybindingsManager.create();
		setKeybindings(this.keybindings);
		this.extensionShortcuts = new ExtensionShortcutBindings(this.keybindings);
		this.panels = new UiPanels({
			mode: () => (this.showsPanelSidebar() ? "fullscreen" : "regular"),
			intents: createClientIntentSink({
				client: () => this.store.client,
				onError: (message) => this.showError(message),
			}),
		});
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.composerBorder = new ComposerBorderAnimator(() => this.ui.requestRender());
		this.defaultEditor = new CustomEditor(this.ui, getEditorTheme(), this.keybindings, {
			paddingX: editorPaddingX,
			autocompleteMaxVisible,
			topBorderLabel: this.planning().mode === "plan" ? PLAN_MODE_EDITOR_LABEL : "ASK VOLT · BUILD",
			placeholder: "Type a request or / for commands",
		});
		this.defaultEditor.borderSideRenderer = (side) => this.composerBorder.renderSide(side);
		this.editor = this.defaultEditor;
		this.workTabStrip.count.onOpen = () => this.toggleSubagentPicker();
		this.editorContainer = new WorkEditorContainer(this.workTabStrip.count);
		this.editorContainer.addChild(this.editor as Component);
		this.imageAttachmentStrip = new ImageAttachmentStrip({
			getAttachments: () => this.draftImages.activeInText(this.editor.getText()),
			isVisible: () => this.offersImageAttachments(),
			onInspect: (attachmentIndex) => this.showImageLightbox(attachmentIndex),
		});
		this.planStatus = new PlanStatusComponent(this.planning(), {
			getTerminalRows: () => this.ui.terminal.rows,
			onOpenDetails: () => this.showPlanDetails(),
			onClosePlan: () => {
				void this.handlePlanDetailsAction("close");
			},
		});
		this.planStatusContainer.addChild(this.planStatus);
		this.planInspector = new PlanInspectorComponent({
			planning: this.planning(),
			fullscreenScrollbar: this.settingsManager.getFullscreenScrollbar(),
			onAction: (action) => {
				void this.handlePlanDetailsAction(action);
			},
			onReturnFocus: () => this.focusConversation(),
			onToggleFocus: () => this.togglePlanPaneFocus(),
			onTextInput: (data) => this.composeFromPlanChooser(data),
			onHidden: (hidden) => {
				if (!hidden) {
					this.setPlanHasNoRoom(false);
					return;
				}
				// Under an overlay the panel is only where the keys return to, so there is nothing to explain.
				if (this.planInspector.focused) this.setPlanHasNoRoom(true);
				this.focusConversation(true);
			},
			requestRender: () => this.ui.requestRender(),
		});
		this.footer = new FooterComponent(
			() => this.footerViewModel(),
			() => this.ui.requestRender(),
			{
				onSelectModel: () => this.runKeyAction(() => this.handleModelCommand()),
				onSelectThinking: () => this.toggleThinkingPicker(),
				onToggleFast: () => this.runKeyAction(() => this.handleFastCommand("")),
			},
		);
		this.footerContainer.addChild(this.footer);
		const workTabStatus = new WorkTabStatus(
			() => this.workTabStrip.works().filter(({ item }) => item.kind !== "subagent"),
			() => this.nextWorkTab() !== undefined,
		);
		this.footerContainer.addChild({
			render: (width) => {
				if (this.ui.mode !== "fullscreen") return this.workStatus.render(width);
				return this.workTab ? createRenderFrame([]) : workTabStatus.render(width);
			},
			invalidate: () => undefined,
		});
		this.fullscreenTranscript = this.chatContainer.list;
		this.fullscreenFlexibleSlot = new VStack();
		fillSlot(this.fullscreenFlexibleSlot, this.fullscreenTranscript);
		const fullscreenDock = new VStack([
			// A running shell command names the key that cancels it, which a work tab takes.
			{ component: this.pendingShellRows, shrink: 4, minSize: 0, visible: () => this.workTab === undefined },
			{ component: this.queueContainer, shrink: 4, minSize: 0 },
			{ component: this.statusContainer, shrink: 4, minSize: 0 },
			{ component: this.widgetContainerAbove, shrink: 3, minSize: 0 },
			{
				component: this.planStatusContainer,
				shrink: 2,
				minSize: 0,
				visible: () => !this.mainView.isTerminalSplit(),
			},
			{ component: this.workTabStrip, shrink: 2, minSize: 0, visible: () => this.offersWorkTabs() },
			{
				component: this.imageAttachmentStrip,
				shrink: 2,
				minSize: 0,
				visible: () => this.imageAttachmentStrip.hasAttachments(),
			},
			{ component: this.editorContainer, shrink: 1, minSize: 1 },
			{ component: this.widgetContainerBelow, shrink: 3, minSize: 0 },
		]);
		// Sidebar panels show beside the transcript while the terminal is wide enough.
		const fullscreenBody = new HStack(
			[
				{ component: this.fullscreenFlexibleSlot, basis: 0, grow: 1, shrink: 1, minSize: 0 },
				{
					component: this.panels.sidebar,
					basis: PANEL_SIDEBAR_COLUMNS,
					grow: 0,
					shrink: 0,
					minSize: PANEL_SIDEBAR_COLUMNS,
					maxSize: PANEL_SIDEBAR_COLUMNS,
					visible: () => this.showsPanelSidebar() && this.panels.has("sidebar"),
				},
			],
			{ gap: 1 },
		);
		this.fullscreenConversationRoot = new VStack([
			{ component: fullscreenBody, basis: 0, grow: 1, shrink: 1, minSize: 0 },
			{ component: fullscreenDock, shrink: 1, minSize: 0 },
		]);
		this.mainView = new ResponsivePlanLayoutComponent({
			planning: this.planning(),
			transcript: this.chatContainer,
			abovePlan: [this.pendingMessagesContainer, this.statusContainer, this.widgetContainerAbove],
			compactPlan: [this.planStatusContainer, this.planDetailsContainer],
			belowPlan: [this.imageAttachmentStrip, this.editorContainer, this.widgetContainerBelow],
			fullscreenConversation: this.fullscreenConversationRoot,
			inspector: this.planInspector,
			footer: this.footerContainer,
			getTerminalColumns: () => this.ui.terminal.columns,
			getTerminalRows: () => this.ui.terminal.rows,
			onSplitChange: (split) => this.handlePlanSplitChange(split),
			onFocusConversation: () => {
				if (this.planInspector.focused) {
					this.focusConversation();
					this.ui.requestRender();
				}
			},
			onFocusPlan: () => {
				if (!this.planInspector.focused && this.focusPlanInspector()) {
					this.ui.requestRender();
				}
			},
		});
		this.conversationView = {
			regularComponents: [this.mainView],
			fullscreenRoot: this.mainView.getFullscreenLayout(),
		};
		this.activeView = this.conversationView;
		this.loadingScreen = new LoadingScreenComponent(this.ui);
		this.loadingView = this.createDedicatedView(this.loadingScreen);

		// Load hide thinking block setting
		this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();

		// The conversation's own themes register once its client lists them (registerThemes).
		initTheme(this.settingsManager.getTheme(), true);
	}

	private async detectThemeIfUnset(): Promise<void> {
		if (this.settingsManager.getTheme()) {
			return;
		}

		const detection = await detectTerminalBackgroundTheme({ ui: this.ui, timeoutMs: 100 });
		const result = setTheme(detection.theme, true);
		if (!result.success) {
			return;
		}

		if (detection.confidence === "high" && this.settingsManager.getLoadError("global") === null) {
			this.settingsManager.setTheme(detection.theme);
			await this.settingsManager.flush();
		}
		this.updateEditorBorderColor();
		this.ui.requestRender();
	}

	/**
	 * The editor's completions: the TUI's own slash commands, then those the
	 * conversation's intents catalog offers (intent aliases, extension
	 * commands, prompt templates, and skills when skill commands are on), and
	 * `@` paths in the conversation's working directory.
	 */
	private createBaseAutocompleteProvider(): AutocompleteProvider {
		const slashCommands: SlashCommand[] = BUILTIN_SLASH_COMMANDS.map((command) => ({
			name: command.name,
			description: command.description,
		}));

		const modelCommand = slashCommands.find((command) => command.name === "model");
		if (modelCommand) {
			modelCommand.getArgumentCompletions = async (prefix: string): Promise<AutocompleteItem[] | null> => {
				// The models the cycle steps through: the scoped ones, or every available one.
				let scope: readonly { provider: string; modelId: string }[];
				try {
					scope = (await this.store.client.query("models")).cycleScope;
				} catch {
					return null;
				}
				// Fuzzy filter by model ID + provider (allows "opus anthropic" to match)
				const filtered = fuzzyFilter([...scope], prefix, (item) => `${item.modelId} ${item.provider}`);
				if (filtered.length === 0) return null;
				return filtered.map((item) => ({
					value: `${item.provider}/${item.modelId}`,
					label: item.modelId,
					description: item.provider,
				}));
			};
		}

		const profileCommand = slashCommands.find((command) => command.name === "profile");
		if (profileCommand) {
			profileCommand.getArgumentCompletions = async (prefix: string): Promise<AutocompleteItem[] | null> => {
				let settings: { profile: string; profiles?: string[] };
				try {
					settings = await this.store.client.query("settings");
				} catch {
					return null;
				}
				const filtered = fuzzyFilter(settings.profiles ?? [], prefix, (name) => name);
				if (filtered.length === 0) return null;
				return filtered.map((name) => ({
					value: name,
					label: name,
					description: name === settings.profile ? "current profile" : "profile",
				}));
			};
		}

		const reviewSlashCommand = slashCommands.find((command) => command.name === "review");
		if (reviewSlashCommand) {
			// The words and flags come from the grammar the host declares for its review intent.
			reviewSlashCommand.getArgumentCompletions = async (prefix: string): Promise<AutocompleteItem[] | null> => {
				let command: IntentCommand | undefined;
				try {
					command = this.readReviewCommand();
				} catch {
					return null;
				}
				if (!command) return null;
				const named = this.reviewEngineCommand(
					command,
					await this.loadReviewEngines(),
					prefix,
					this.settingsManager.getReviewEngine(),
				);
				const completions = await completeIntentCommand(named.command, prefix, (field, text) =>
					this.reviewCompletions(field, text),
				);
				if (completions.length === 0) return null;
				return completions.map((completion) => ({
					value: completion.value,
					label: completion.label,
					...(completion.description === undefined ? {} : { description: completion.description }),
				}));
			};
		}

		const catalogCommands = this.input.slashCommands(new Set(slashCommands.map((command) => command.name)), {
			skills: this.settingsManager.getEnableSkillCommands(),
		});
		return new CombinedAutocompleteProvider(
			[...slashCommands, ...catalogCommands],
			this.input.catalog.cwd ?? process.cwd(),
			this.fdPath,
		);
	}

	private setupAutocompleteProvider(): void {
		// The extensions' completion providers answer through the host's editor_completions query.
		const provider = withEditorCompletions(this.createBaseAutocompleteProvider(), {
			triggers: this.input.catalog.completionTriggers,
			complete: (text, cursor) => this.store.client.query("editor_completions", { text, cursor }),
		});
		this.defaultEditor.setAutocompleteProvider(provider);
	}

	/**
	 * Load the input catalog of the conversation the store shows, and offer
	 * what it holds: slash commands, completions, and shortcuts. A catalog the
	 * TUI could not load leaves the TUI's own commands and keys.
	 */
	private async refreshInput(): Promise<void> {
		try {
			if (!(await this.input.load())) return;
		} catch (error) {
			if (this.store.conversation !== undefined) {
				this.showWarning(
					`Could not load the conversation's commands: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return;
		}
		this.setupAutocompleteProvider();
		this.setupExtensionShortcuts();
		this.ui.requestRender();
	}

	private showStartupNoticesIfNeeded(): void {
		if (this.startupNoticesShown) {
			return;
		}
		this.startupNoticesShown = true;

		if (!this.changelogMarkdown) {
			return;
		}

		if (this.chatContainer.children.length > 0) {
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(new DynamicBorder());
		if (this.settingsManager.getCollapseChangelog()) {
			const versionMatch = this.changelogMarkdown.match(/##\s+\[?(\d+\.\d+\.\d+)\]?/);
			const latestVersion = versionMatch ? versionMatch[1] : this.version;
			const condensedText = `Updated to v${latestVersion}. Use ${theme.bold("/changelog")} to view full changelog.`;
			this.chatContainer.addChild(new Text(condensedText, 1, 0));
		} else {
			this.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", "What's New")), 1, 0));
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(
				new Markdown(this.changelogMarkdown.trim(), 1, 0, this.getMarkdownThemeWithSettings()),
			);
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(new DynamicBorder());
	}

	async init(): Promise<void> {
		if (this.isInitialized) return;

		if (!this.view) this.registerSignalHandlers();

		// Ensure fd and rg are available (downloads if missing, adds to PATH via getBinDir)
		// Both are needed: fd for autocomplete, rg for grep tool and bash commands
		const [fdPath] = await Promise.all([ensureTool("fd"), ensureTool("rg")]);
		this.view?.disconnected.throwIfAborted();
		// The composer starts it with Node's own spawn.
		this.fdPath = fdPath && programPath(fdPath);

		// The loading screen shows until the conversation does. The editor keeps the keyboard, so what is
		// typed meanwhile waits in it. The first frame is not forced: it leaves the terminal's scrollback.
		this.renderWidgets(); // Initialize with default spacer
		const loaded = this.showLoadingScreen(`Starting ${APP_TITLE}`, this.editor, false);

		this.setupKeyHandlers();
		this.setupPlanPaneInputRouting();
		this.setupEditorSubmitHandler();
		this.refreshPlanningUi();

		// Start the UI before initializing extensions so session_start handlers can use interactive dialogs
		this.ui.start();
		this.isInitialized = true;

		await this.detectThemeIfUnset();

		// Add header with keybindings from config (unless silenced)
		if (this.options.verbose || !this.settingsManager.getQuietStartup()) {
			// Build startup instructions using keybinding hint helpers
			const hint = (keybinding: AppKeybinding, description: string) => keyHint(keybinding, description);

			const expandedInstructions = [
				hint("app.interrupt", "to interrupt"),
				hint("app.clear", "to clear"),
				rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
				hint("app.exit", "to exit (empty)"),
				hint("app.suspend", "to suspend"),
				keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
				hint("app.plan.togglePane", "to focus the plan pane"),
				hint("app.thinking.cycle", "to cycle thinking level"),
				rawKeyHint(`${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`, "to cycle models"),
				hint("app.model.select", "to select model"),
				hint("app.tools.expand", "to expand tools"),
				hint("app.thinking.toggle", "to expand thinking"),
				hint("app.editor.external", "for external editor"),
				rawKeyHint("/", "for commands"),
				rawKeyHint("!", "to run bash"),
				rawKeyHint("!!", "to run bash (no context)"),
				hint("app.message.followUp", "to queue follow-up"),
				hint("app.message.dequeue", "to edit all queued messages"),
				hint("app.clipboard.pasteImage", "to paste image"),
				hint("app.images.inspect", "to inspect images"),
				rawKeyHint("drop files", "to attach"),
			].join("\n");
			const compactInstructions = [
				hint("app.interrupt", "interrupt"),
				rawKeyHint(`${keyText("app.clear")}/${keyText("app.exit")}`, "clear/exit"),
				rawKeyHint("/", "commands"),
				rawKeyHint("!", "bash"),
				hint("app.tools.expand", "more"),
			].join(theme.fg("muted", " · "));
			const compactOnboarding = theme.fg(
				"dim",
				`Press ${keyText("app.tools.expand")} to show full startup help and loaded resources.`,
			);
			const onboarding = theme.fg(
				"dim",
				`Volt can explain its own features and look up its docs. Ask it how to use or extend Volt.`,
			);
			this.builtInHeader = new StartupHeaderComponent({
				version: this.version,
				compactInstructions,
				expandedInstructions,
				expansionHint: compactOnboarding,
				onboarding,
				expanded: this.getStartupExpansionState(),
				getTerminalRows: () => this.ui.terminal.rows,
				requestRender: () => this.ui.requestRender(),
				shouldAnimate: () => this.activeView === this.conversationView && this.canAnimateStartupHeader(),
			});

			// Setup UI layout
			this.headerContainer.addChild(new Spacer(1));
			this.headerContainer.addChild(this.builtInHeader);
			this.headerContainer.addChild(new Spacer(1));
		} else {
			// Minimal header when silenced
			this.builtInHeader = new Text("", 0, 0);
			this.headerContainer.addChild(this.builtInHeader);
		}
		this.ui.requestRender();

		await this.connect();
		if (this.isShuttingDown) return;
		// Startup ends here. The loading screen leaves once the conversation's host finished starting too (a
		// daemon brings its phone transport up after it serves the TUI), and its own first snap has shown.
		const hostStarted = this.connector.started?.({ onStatus: (status) => this.showHostWait({ open: status }) });
		void (hostStarted ?? Promise.resolve()).then(() => loaded());

		this.connector.onThemeSnapshot((themeName) => this.applyDaemonThemeSnapshot(themeName));
	}

	/**
	 * The theme changed, wherever from: draw everything in it, the conversation also while another view covers it.
	 */
	private themeChanged(): void {
		this.ui.invalidate();
		// A covered conversation is not mounted, and the sidebar is not among the main view's children.
		this.mainView.invalidate();
		this.panels.sidebar.invalidate();
		this.composerBorder.invalidate();
		this.loadingAnimation?.setIndicator(this.getWorkingSweep());
		this.updateEditorBorderColor();
		// Scrollback shows the old theme: regular mode redraws it, after /transcript once it is back.
		if (!(this.renderer instanceof TuiMainScreen)) {
			this.mainView.requestReplay();
		} else if (this.loading === undefined || this.chatContainer.hasScrollback) {
			// Under the startup screen nothing of Volt is in scrollback yet: a replay would clear what the shell left.
			this.renderer.replayScrollback();
		}
		this.ui.requestRender();
	}

	/**
	 * Connect the TUI's client through its connector and show its
	 * conversation; the client follows each move by reconnecting. The UI runs
	 * first: the conversation's session_start dialogs show through the live
	 * view before the conversation is ready. The TUI reads its own settings
	 * where the conversation runs; what its extensions contribute shows before
	 * its messages, its slash commands and shortcuts as its intents catalog
	 * lists them, its resources as the `resources` query lists them; what was
	 * said meanwhile and what loading it reported show below them; then the
	 * models its cycle steps through, when scoped.
	 */
	private async connect(): Promise<void> {
		// What the conversation brings with it can change the theme before it shows.
		onThemeChange(() => this.themeChanged());
		try {
			await connectThrough(this.connector, {
				name: "volt-tui",
				hostRequests: TUI_HOST_REQUESTS,
				requestTimeoutMs: TUI_REQUEST_TIMEOUT_MS,
				onClient: (client) => this.store.attach(client),
				onMoving: (giveUp) => this.setGiveUpMove(giveUp),
				onOpened: (opened) => {
					this.setGiveUpMove(undefined);
					// What the connector says about a conversation it opened, such as options its host did not apply.
					for (const notice of opened.notices) this.showWarning(notice);
				},
				onNotice: (notice) => this.showWarning(notice),
				onShutdownRequested: () => this.onShutdownRequested(),
				onLost: (error) => {
					this.lostCause = error;
				},
				onStatus: (status) => this.showHostWait({ open: status }),
				askWorkspaceRegistration: (directory) =>
					this.blockedWhile("permission", () => this.askWorkspaceRegistration(directory)),
				askHostRequest: (request, signal) =>
					this.blockedWhile("permission", () => this.askOpenRequest(request, signal)),
				onReconnecting: (attempt) => {
					this.refreshSettings("offline");
					// On the way back from a move, rendering waits for a conversation that may take long to show.
					this.releaseRendering();
					this.endOpeningScreen();
					this.showHostWait({
						reconnect:
							attempt.reason === "shutdown"
								? "Host restarting"
								: `Reconnecting${attempt.error === undefined ? "" : ` (${attempt.error.message})`}`,
					});
				},
				onReconnected: () => {
					this.showHostWait({ reconnect: undefined });
					// The resumed log need not include a snapshot or replay missed catalog notifications.
					this.refreshSettings("reconnect");
					void this.followReopenedFolder();
				},
				onMoveFailed: (error) => {
					this.setGiveUpMove(undefined);
					this.showError(`Could not open the conversation: ${error.message}`);
				},
				onStopped: (error) => {
					this.showHostWait({ reconnect: undefined });
					// A TUI that stopped (it quits, or its startup benchmark ended) let go of its conversation itself.
					if (this.isShuttingDown || this.endingLostSession || !this.isInitialized) return;
					void this.handleFatalRuntimeError("Volt lost its conversation", error, {
						unsentDraft: this.editor.getText(),
					});
				},
			});
		} catch (error) {
			if (this.isShuttingDown) return;
			return this.handleFatalRuntimeError("Volt could not open its conversation", error, {
				unsentDraft: this.editor.getText(),
			});
		}
		const client = this.store.client;
		if (this.options.sessionName !== undefined) {
			await client
				.intent("set_session_name", { name: this.options.sessionName })
				.catch((error: unknown) => this.showWarning(`Could not name the session: ${errorText(error)}`));
		}
		const [, resources, scope, models] = await Promise.all([
			this.input.load().catch((error: unknown) => {
				this.showWarning(
					`Could not load the conversation's commands: ${error instanceof Error ? error.message : String(error)}`,
				);
			}),
			client.query("resources").catch(() => undefined),
			this.readSettingsScope(),
			client.query("models").catch(() => undefined),
		]);
		this.resources = resources;
		if (scope) await this.followSettings(scope);
		// The changelog shows new entries in a new conversation only.
		this.changelogMarkdown = this.getChangelogForDisplay();
		this.connected = true;
		this.clientConnected.resolve();
		this.showConversation({ afresh: false, scope });
		this.showLoadReports("start", this.keybindings.getError());
		this.showModelScope(models);
	}

	/**
	 * The models the model cycle keys step through, when a scope limits them,
	 * under the startup header unless startup is quiet.
	 */
	private showModelScope(catalog: QueryResult<"models"> | undefined): void {
		if (catalog === undefined || (!this.options.verbose && this.settingsManager.getQuietStartup())) return;
		const scope = scopedModels(catalog.models, catalog.cycleScope);
		if (scope.length === 0) return;
		const modelList = scope
			.map((scoped) => `${scoped.modelId}${scoped.thinkingLevel ? `:${scoped.thinkingLevel}` : ""}`)
			.join(", ");
		const cycleKeys = this.keybindings.getKeys("app.model.cycleForward");
		const cycleHint =
			cycleKeys.length > 0
				? theme.fg("muted", ` (${formatKeyText(cycleKeys.join("/"), { capitalize: true })} to cycle)`)
				: "";
		// Under the startup header, as the cycle keys' hint shows there.
		this.headerContainer.addChild(new Text(`${theme.fg("dim", `Model scope: ${modelList}`)}${cycleHint}`, 1, 0));
		this.headerContainer.addChild(new Spacer(1));
		this.ui.requestRender();
	}

	/**
	 * Update the terminal title (terminal-title.ts) from the status, what the
	 * shown conversation does or its name, and the directory it works in,
	 * unless an extension set one; without the directory yet, once it is known.
	 */
	private updateTerminalTitle(): void {
		const cwd = shownWorkDirectory(this.store, this.catalogs)?.path;
		if (this.extensionTitle !== undefined || cwd === undefined) return;
		const showing = this.store.conversation !== undefined;
		const work = this.store.state.work;
		const held: ClientWorkItem[] = [];
		if (showing) {
			// Work an executor holds, as `workRunning` counts it.
			for (const value of this.store.live.values.values()) {
				const item = value.kind === "work" ? work.get(value.workId) : undefined;
				if (item !== undefined) held.push(item);
			}
		}
		this.writeTerminalTitle(
			terminalTitle({
				status: this.titleStatus,
				compacting: showing && this.store.phase?.compaction !== undefined,
				work: held,
				name: this.store.state.name ?? undefined,
				directory: path.basename(cwd),
			}),
		);
	}

	/** Write `title` unless it shows already: the status follows every store change, and terminals redraw tabs on each write. */
	private writeTerminalTitle(title: string): void {
		if (title === this.writtenTitle) return;
		this.writtenTitle = title;
		this.ui.terminal.setTitle(title);
	}

	/**
	 * Run the interactive mode. This is the main entry point.
	 * Initializes the UI, shows warnings, processes initial messages, and starts the interactive loop.
	 */
	async run(): Promise<void> {
		try {
			const view = this.view;
			if (!view) return await this.runInteractiveLoop();
			const disconnect = () => {
				void this.shutdown({ fromSignal: true }).catch(() => view.finish(1));
			};
			view.disconnected.throwIfAborted();
			view.disconnected.addEventListener("abort", disconnect, { once: true });
			try {
				await this.runInteractiveLoop();
			} finally {
				view.disconnected.removeEventListener("abort", disconnect);
				stopThemeWatcher();
			}
		} catch (error) {
			const cleanupErrors: unknown[] = [];
			try {
				this.stop();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			try {
				await this.disposeRuntimeHost();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			try {
				stopThemeWatcher();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			if (cleanupErrors.length > 0) {
				throw new AggregateError([error, ...cleanupErrors], "Interactive mode failed and cleanup did not complete");
			}
			throw error;
		}
	}

	private async runInteractiveLoop(): Promise<void> {
		await this.init();
		if (this.isShuttingDown) return this.view?.finished;

		// Start version check asynchronously
		checkForNewVoltVersion(this.version).then((newRelease) => {
			if (newRelease) {
				this.showNewVersionNotification(newRelease);
			}
		});

		// Start package update check asynchronously
		this.checkForPackageUpdates().then((updates) => {
			if (updates.length > 0) {
				this.showPackageUpdateNotification(updates);
			}
		});

		// Check tmux keyboard setup asynchronously
		this.checkTmuxKeyboardSetup().then((warning) => {
			if (warning) {
				this.showWarning(warning);
			}
		});

		const { initialMessage, initialImages, initialMessages } = this.options;

		await this.sendInitialMessages([
			...(initialMessage ? [{ text: initialMessage, images: initialImages }] : []),
			...(initialMessages ?? []).map((text) => ({ text })),
		]);

		if (this.view) return this.view.finished;
		// What the user sends goes out from the editor; the TUI runs until it shuts down, which ends the process.
		await new Promise<never>(() => {});
	}

	/** Send the messages the TUI started with, one after another, each as a prompt once the one before settled. */
	private async sendInitialMessages(messages: readonly { text: string; images?: ImageContent[] }[]): Promise<void> {
		for (const { text, images } of messages) {
			try {
				await this.store.client.promptAndWait(text, {
					...(images === undefined ? {} : { images }),
					timeoutMs: TUI_REQUEST_TIMEOUT_MS,
				});
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
		}
	}

	private async checkForPackageUpdates(): Promise<string[]> {
		if (process.env.VOLT_OFFLINE) {
			return [];
		}

		try {
			// Where its settings are read: the conversation's project, not always the directory it runs in.
			const packageManager = new DefaultPackageManager({
				cwd: this.settingsScope.cwd,
				agentDir: getAgentDir(),
				settingsManager: this.settingsManager,
			});
			const updates = await packageManager.checkForAvailableUpdates();
			return updates.map((update) => update.displayName);
		} catch {
			return [];
		}
	}

	private async checkTmuxKeyboardSetup(): Promise<string | undefined> {
		if (!process.env.TMUX) return undefined;

		const runTmuxShow = (option: string): Promise<string | undefined> => {
			return new Promise((resolve) => {
				const proc = spawn(programPath("tmux"), ["show", "-gv", option], {
					stdio: ["ignore", "pipe", "ignore"],
				});
				let stdout = "";
				const timer = setTimeout(() => {
					proc.kill();
					resolve(undefined);
				}, 2000);

				proc.stdout?.on("data", (data) => {
					stdout += data.toString();
				});
				proc.on("error", () => {
					clearTimeout(timer);
					resolve(undefined);
				});
				proc.on("close", (code) => {
					clearTimeout(timer);
					resolve(code === 0 ? stdout.trim() : undefined);
				});
			});
		};

		const [extendedKeys, extendedKeysFormat] = await Promise.all([
			runTmuxShow("extended-keys"),
			runTmuxShow("extended-keys-format"),
		]);

		// If we couldn't query tmux (timeout, sandbox, etc.), don't warn
		if (extendedKeys === undefined) return undefined;

		if (extendedKeys !== "on" && extendedKeys !== "always") {
			return "tmux extended-keys is off. Modified Enter keys may not work. Add `set -g extended-keys on` to ~/.tmux.conf and restart tmux.";
		}

		if (extendedKeysFormat === "xterm") {
			return "tmux extended-keys-format is xterm. Volt works best with csi-u. Add `set -g extended-keys-format csi-u` to ~/.tmux.conf and restart tmux.";
		}

		return undefined;
	}

	/**
	 * Get changelog entries to display on startup.
	 * Only shows new entries since last seen version, skips for resumed sessions.
	 */
	private getChangelogForDisplay(): string | undefined {
		// Skip changelog for resumed/continued sessions (already have messages)
		if (this.store.state.entries.some((entry) => entry.type === "message")) {
			return undefined;
		}

		// An unreadable file looks like a fresh install, but recording the version would make shutdown's flush fail.
		if (this.settingsManager.getLoadError("global") !== null) {
			return undefined;
		}

		const lastVersion = this.settingsManager.getLastChangelogVersion();
		const changelogPath = getChangelogPath();
		const entries = parseChangelog(changelogPath);

		if (!lastVersion) {
			// Fresh install - record the version, send telemetry, don't show changelog
			this.settingsManager.setLastChangelogVersion(VERSION);
			this.reportInstallTelemetry(VERSION);
			return undefined;
		}

		const newEntries = getNewEntries(entries, lastVersion);
		if (newEntries.length > 0) {
			this.settingsManager.setLastChangelogVersion(VERSION);
			this.reportInstallTelemetry(VERSION);
			return newEntries.map((e) => normalizeChangelogLinks(e.content, e)).join("\n\n");
		}

		return undefined;
	}

	private reportInstallTelemetry(version: string): void {
		if (process.env.VOLT_OFFLINE) {
			return;
		}

		if (!isInstallTelemetryEnabled(this.settingsManager)) {
			return;
		}

		const reportInstallUrl = process.env.VOLT_REPORT_INSTALL_URL;
		if (!reportInstallUrl) {
			return;
		}

		const url = new URL(reportInstallUrl);
		url.searchParams.set("version", version);
		void fetch(url, {
			headers: {
				"User-Agent": getVoltUserAgent(version),
			},
			signal: AbortSignal.timeout(5000),
		})
			.then(() => undefined)
			.catch(() => undefined);
	}

	/** The Markdown theme, with code indented as the TUI's settings say when it draws. */
	private getMarkdownThemeWithSettings(): MarkdownTheme {
		const codeBlockIndent = (): string => this.settingsManager.getCodeBlockIndent();
		return {
			...getMarkdownTheme(),
			get codeBlockIndent() {
				return codeBlockIndent();
			},
		};
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	private formatDisplayPath(p: string): string {
		const home = os.homedir();
		let result = p;

		// Replace home directory with ~
		if (result.startsWith(home)) {
			result = `~${result.slice(home.length)}`;
		}

		return result;
	}

	private formatExtensionDisplayPath(path: string): string {
		let result = this.formatDisplayPath(path);
		result = result.replace(/\/index\.ts$/, "").replace(/\/index\.js$/, "");
		return result;
	}

	private getStartupExpansionState(): boolean {
		return this.options.verbose || this.toolOutputExpanded;
	}

	/**
	 * Get a short path relative to the package root for display.
	 */
	private getShortPath(fullPath: string, sourceInfo?: ResourceSource): string {
		const baseDir = sourceInfo?.baseDir;
		if (baseDir && this.isPackageSource(sourceInfo)) {
			const relativePath = path.relative(path.resolve(baseDir), path.resolve(fullPath));
			if (
				relativePath &&
				relativePath !== "." &&
				!relativePath.startsWith("..") &&
				!relativePath.startsWith(`..${path.sep}`) &&
				!path.isAbsolute(relativePath)
			) {
				return relativePath.replace(/\\/g, "/");
			}
		}

		const source = sourceInfo?.source ?? "";
		const npmMatch = fullPath.match(/node_modules\/(@?[^/]+(?:\/[^/]+)?)\/(.*)/);
		if (npmMatch && source.startsWith("npm:")) {
			return npmMatch[2];
		}

		const gitMatch = fullPath.match(/git\/[^/]+\/[^/]+\/(.*)/);
		if (gitMatch && source.startsWith("git:")) {
			return gitMatch[1];
		}

		return this.formatDisplayPath(fullPath);
	}

	private getDisplaySourceInfo(sourceInfo?: ResourceSource): {
		label: string;
		scopeLabel?: string;
		color: "accent" | "muted";
	} {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "local") {
			if (scope === "user") {
				return { label: "user", color: "muted" };
			}
			if (scope === "project") {
				return { label: "project", color: "muted" };
			}
			if (scope === "temporary") {
				return { label: "path", scopeLabel: "temp", color: "muted" };
			}
			return { label: "path", color: "muted" };
		}

		if (source === "cli") {
			return { label: "path", scopeLabel: scope === "temporary" ? "temp" : undefined, color: "muted" };
		}

		const scopeLabel =
			scope === "user" ? "user" : scope === "project" ? "project" : scope === "temporary" ? "temp" : undefined;
		return { label: source, scopeLabel, color: "accent" };
	}

	private getScopeGroup(sourceInfo?: ResourceSource): "user" | "project" | "path" {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "cli" || scope === "temporary") return "path";
		if (scope === "user") return "user";
		if (scope === "project") return "project";
		return "path";
	}

	private isPackageSource(sourceInfo?: ResourceSource): boolean {
		const source = sourceInfo?.source ?? "";
		return source.startsWith("npm:") || source.startsWith("git:");
	}

	private buildScopeGroups(items: Array<{ path: string; sourceInfo?: ResourceSource }>): Array<{
		scope: "user" | "project" | "path";
		paths: Array<{ path: string; sourceInfo?: ResourceSource }>;
		packages: Map<string, Array<{ path: string; sourceInfo?: ResourceSource }>>;
	}> {
		const groups: Record<
			"user" | "project" | "path",
			{
				scope: "user" | "project" | "path";
				paths: Array<{ path: string; sourceInfo?: ResourceSource }>;
				packages: Map<string, Array<{ path: string; sourceInfo?: ResourceSource }>>;
			}
		> = {
			user: { scope: "user", paths: [], packages: new Map() },
			project: { scope: "project", paths: [], packages: new Map() },
			path: { scope: "path", paths: [], packages: new Map() },
		};

		for (const item of items) {
			const groupKey = this.getScopeGroup(item.sourceInfo);
			const group = groups[groupKey];
			const source = item.sourceInfo?.source ?? "local";

			if (this.isPackageSource(item.sourceInfo)) {
				const list = group.packages.get(source) ?? [];
				list.push(item);
				group.packages.set(source, list);
			} else {
				group.paths.push(item);
			}
		}

		return [groups.project, groups.user, groups.path].filter(
			(group) => group.paths.length > 0 || group.packages.size > 0,
		);
	}

	private formatScopeGroups(
		groups: Array<{
			scope: "user" | "project" | "path";
			paths: Array<{ path: string; sourceInfo?: ResourceSource }>;
			packages: Map<string, Array<{ path: string; sourceInfo?: ResourceSource }>>;
		}>,
		options: {
			formatPath: (item: { path: string; sourceInfo?: ResourceSource }) => string;
			formatPackagePath: (item: { path: string; sourceInfo?: ResourceSource }, source: string) => string;
		},
	): string {
		const lines: string[] = [];

		for (const group of groups) {
			lines.push(`  ${theme.fg("accent", group.scope)}`);

			const sortedPaths = [...group.paths].sort((a, b) => a.path.localeCompare(b.path));
			for (const item of sortedPaths) {
				lines.push(theme.fg("dim", `    ${options.formatPath(item)}`));
			}

			const sortedPackages = Array.from(group.packages.entries()).sort(([a], [b]) => a.localeCompare(b));
			for (const [source, items] of sortedPackages) {
				lines.push(`    ${theme.fg("mdLink", source)}`);
				const sortedPackagePaths = [...items].sort((a, b) => a.path.localeCompare(b.path));
				for (const item of sortedPackagePaths) {
					lines.push(theme.fg("dim", `      ${options.formatPackagePath(item, source)}`));
				}
			}
		}

		return lines.join("\n");
	}

	private findSourceInfoForPath(p: string, sourceInfos: Map<string, ResourceSource>): ResourceSource | undefined {
		const exact = sourceInfos.get(p);
		if (exact) return exact;

		let current = p;
		while (current.includes("/")) {
			current = current.substring(0, current.lastIndexOf("/"));
			const parent = sourceInfos.get(current);
			if (parent) return parent;
		}

		return undefined;
	}

	private formatPathWithSource(p: string, sourceInfo?: ResourceSource): string {
		if (sourceInfo) {
			const shortPath = this.getShortPath(p, sourceInfo);
			const { label, scopeLabel } = this.getDisplaySourceInfo(sourceInfo);
			const labelText = scopeLabel ? `${label} (${scopeLabel})` : label;
			return `${labelText} ${shortPath}`;
		}
		return this.formatDisplayPath(p);
	}

	private formatDiagnostics(diagnostics: readonly LoadDiagnostic[], sourceInfos: Map<string, ResourceSource>): string {
		const lines: string[] = [];

		// Group collision diagnostics by name
		const collisions = new Map<string, LoadDiagnostic[]>();
		const otherDiagnostics: LoadDiagnostic[] = [];

		for (const d of diagnostics) {
			if (d.type === "collision" && d.collision) {
				const list = collisions.get(d.collision.name) ?? [];
				list.push(d);
				collisions.set(d.collision.name, list);
			} else {
				otherDiagnostics.push(d);
			}
		}

		// Format collision diagnostics grouped by name
		for (const [name, collisionList] of collisions) {
			const first = collisionList[0]?.collision;
			if (!first) continue;
			lines.push(theme.fg("warning", `  "${name}" collision:`));
			lines.push(
				theme.fg(
					"dim",
					`    ${theme.fg("success", "✓")} ${this.formatPathWithSource(first.winnerPath, this.findSourceInfoForPath(first.winnerPath, sourceInfos))}`,
				),
			);
			for (const d of collisionList) {
				if (d.collision) {
					lines.push(
						theme.fg(
							"dim",
							`    ${theme.fg("warning", "✗")} ${this.formatPathWithSource(d.collision.loserPath, this.findSourceInfoForPath(d.collision.loserPath, sourceInfos))} (skipped)`,
						),
					);
				}
			}
		}

		for (const d of otherDiagnostics) {
			if (d.path) {
				const formattedPath = this.formatPathWithSource(d.path, this.findSourceInfoForPath(d.path, sourceInfos));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${formattedPath}`));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `    ${d.message}`));
			} else {
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${d.message}`));
			}
		}

		return lines.join("\n");
	}

	/**
	 * List the resources the conversation loaded, as the `resources` query
	 * last answered, unless startup is quiet (or `force`).
	 */
	private showLoadedResources(options?: { force?: boolean }): void {
		const resources = this.resources;
		if (!resources) return;
		if (!options?.force && !this.options.verbose && this.settingsManager.getQuietStartup()) return;

		const sectionHeader = (name: string) => theme.bold(theme.fg("accent", name.toUpperCase()));

		const extensions = resources.extensions.map((extension) => ({
			path: extension.path,
			...(extension.source === undefined ? {} : { sourceInfo: extension.source }),
		}));

		const sections: Array<{ name: string; count: number; noun: string; body: string }> = [];
		const contextFiles = resources.contextFiles;
		if (contextFiles.length > 0) {
			sections.push({
				name: "Context",
				count: contextFiles.length,
				noun: "context",
				body: contextFiles.map((file) => theme.fg("dim", `  ${this.formatDisplayPath(file.path)}`)).join("\n"),
			});
		}

		const skills = resources.skills;
		if (skills.length > 0) {
			const groups = this.buildScopeGroups(
				skills.map((skill) => ({
					path: skill.path,
					...(skill.source === undefined ? {} : { sourceInfo: skill.source }),
				})),
			);
			sections.push({
				name: "Skills",
				count: skills.length,
				noun: skills.length === 1 ? "skill" : "skills",
				body: this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				}),
			});
		}

		const templates = resources.promptTemplates;
		if (templates.length > 0) {
			const groups = this.buildScopeGroups(
				templates.map((template) => ({
					path: template.path,
					...(template.source === undefined ? {} : { sourceInfo: template.source }),
				})),
			);
			const templateByPath = new Map(templates.map((template) => [template.path, template]));
			sections.push({
				name: "Prompts",
				count: templates.length,
				noun: templates.length === 1 ? "prompt" : "prompts",
				body: this.formatScopeGroups(groups, {
					formatPath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
					formatPackagePath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
				}),
			});
		}

		if (extensions.length > 0) {
			const groups = this.buildScopeGroups(extensions);
			sections.push({
				name: "Extensions",
				count: extensions.length,
				noun: extensions.length === 1 ? "extension" : "extensions",
				body: this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatExtensionDisplayPath(item.path),
					formatPackagePath: (item) =>
						this.formatExtensionDisplayPath(this.getShortPath(item.path, item.sourceInfo)),
				}),
			});
		}

		const customThemes = resources.themes.flatMap((loadedTheme) =>
			loadedTheme.path === undefined
				? []
				: [
						{
							path: loadedTheme.path,
							...(loadedTheme.source === undefined ? {} : { sourceInfo: loadedTheme.source }),
						},
					],
		);
		if (customThemes.length > 0) {
			const groups = this.buildScopeGroups(customThemes);
			sections.push({
				name: "Themes",
				count: customThemes.length,
				noun: customThemes.length === 1 ? "theme" : "themes",
				body: this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				}),
			});
		}

		if (sections.length > 0) {
			const resourceSummary = sections.map((section) => `${section.count} ${section.noun}`).join(" · ");
			const resourceDetails = sections
				.map((section) => `${sectionHeader(section.name)}\n${section.body}`)
				.join("\n\n");
			this.chatContainer.addChild(
				new ExpandableText(
					() => `${theme.bold(theme.fg("accent", "RESOURCES"))}${theme.fg("muted", `  ${resourceSummary}`)}`,
					() => resourceDetails,
					this.getStartupExpansionState(),
					1,
					0,
				),
			);
			this.chatContainer.addChild(new Spacer(1));
		}
	}

	/**
	 * Show below the history what loading the conversation reported, as the
	 * `resources` query last answered: its load problems, then the host's
	 * notices, of which a reload shows only the errors. A warning it holds back
	 * counts as reported only if it was reported before, so the next move shows
	 * it. After a move, what the conversation left reported too is not repeated,
	 * unless it is that a model could not be restored: that is about the one
	 * conversation. The commands and shortcuts the TUI's own commands and keys
	 * take join the extensions' issues, except after a move.
	 */
	private showLoadReports(when: "start" | "reload" | "move", keybindingsError?: string): void {
		if (keybindingsError !== undefined) this.showError(keybindingsError);
		const resources = this.resources;
		if (!resources) return;
		const known = when === "reload" ? new Set<string>() : this.reported;
		this.reported = new Set([
			...resources.diagnostics.map((diagnostic) => JSON.stringify(diagnostic)),
			...resources.notices
				.filter(({ level, message }) => when !== "reload" || level === "error" || this.reported.has(message))
				.map((notice) => notice.message),
		]);
		const sourceInfos = new Map<string, ResourceSource>();
		for (const resource of [...resources.extensions, ...resources.skills, ...resources.promptTemplates]) {
			if (resource.source) sourceInfos.set(resource.path, resource.source);
		}
		for (const loadedTheme of resources.themes) {
			if (loadedTheme.path && loadedTheme.source) sourceInfos.set(loadedTheme.path, loadedTheme.source);
		}
		const diagnosticsOf = (resource: ResourceDiagnostic["resource"]) =>
			resources.diagnostics.filter(
				(diagnostic) => diagnostic.resource === resource && !known.has(JSON.stringify(diagnostic)),
			);
		const inputDiagnostics = when === "move" ? [] : this.inputDiagnostics;
		const sections: Array<{ title: string; diagnostics: readonly LoadDiagnostic[] }> = [
			{ title: "[Skill conflicts]", diagnostics: diagnosticsOf("skill") },
			{ title: "[Prompt conflicts]", diagnostics: diagnosticsOf("prompt") },
			{ title: "[Extension issues]", diagnostics: [...diagnosticsOf("extension"), ...inputDiagnostics] },
			{ title: "[Theme conflicts]", diagnostics: diagnosticsOf("theme") },
		];
		for (const { title, diagnostics } of sections) {
			if (diagnostics.length === 0) continue;
			const last = this.chatContainer.children.at(-1);
			if (last !== undefined && !(last instanceof Spacer)) this.chatContainer.addChild(new Spacer(1));
			const warningLines = this.formatDiagnostics(diagnostics, sourceInfos);
			this.chatContainer.addChild(new Text(`${theme.fg("warning", title)}\n${warningLines}`, 0, 0));
		}
		for (const { level, message } of resources.notices) {
			const skipped =
				when === "reload" ? level !== "error" : known.has(message) && !message.startsWith(MODEL_NOT_RESTORED);
			if (!skipped) this.showNotice(level, message, HOST_NOTICE_SOURCE, undefined);
		}
	}

	/**
	 * Show what the TUI waits for from its host in the status area, with how
	 * long it has waited: what an open waits for (the daemon starting, which
	 * can take minutes while a previous daemon's conversations stop; a worker
	 * starting), else the lost connection it resumes. Nothing once it waits
	 * for neither. The opening screen always says how long the move takes, and
	 * how to go back while that is possible.
	 */
	private showHostWait(change: { open?: string | undefined; reconnect?: string | undefined }): void {
		this.hostWait = { ...this.hostWait, ...change };
		const shown = this.hostWaitLoader;
		const text = (): string | undefined => {
			const movingSince = this.coversMove() ? this.movingSince : undefined;
			const label =
				this.hostWait.open ??
				this.hostWait.reconnect ??
				(movingSince === undefined ? undefined : "Opening the conversation");
			if (label === undefined) return undefined;
			const waited = Date.now() - (movingSince ?? this.hostWaitLoader?.startedAt ?? Date.now());
			const shownWait =
				movingSince !== undefined || waited >= 2_000 ? ` (${formatDuration(waited, { wholeSeconds: true })})` : "";
			const hint =
				movingSince !== undefined && this.giveUpMove !== undefined
					? ` · ${keyText("app.interrupt")} to go back`
					: "";
			return `${label}...${shownWait}${hint}`;
		};
		// The loading screen covers the status area: it shows the wait under its message.
		const show = (loader: Loader): void => {
			loader.setMessage(text() ?? "");
			this.loadingScreen.setDetail(text());
		};
		if (text() === undefined) {
			this.loadingScreen.setDetail(undefined);
			if (!shown) return;
			this.hostWaitLoader = undefined;
			clearInterval(shown.timer);
			shown.loader.stop();
			this.statusContainer.removeChild(shown.loader);
			this.ui.requestRender();
			return;
		}
		if (!shown) {
			const loader = new Loader(
				this.ui,
				(spinner) => theme.fg("warning", spinner),
				(message) => theme.fg("muted", message),
				"",
			);
			const timer = setInterval(() => show(loader), 1_000);
			timer.unref?.();
			this.hostWaitLoader = { loader, startedAt: Date.now(), timer };
			this.statusContainer.addChild(loader);
		}
		if (this.hostWaitLoader) show(this.hostWaitLoader.loader);
		this.ui.requestRender();
	}

	/** Report the TUI blocked on `kind` (none: not blocked) while `show` waits on the user. */
	private async blockedWhile<T>(kind: ProgramStatusBlockedKind | undefined, show: () => Promise<T>): Promise<T> {
		if (kind === undefined) return show();
		const entry = { kind };
		this.blockedRequests.add(entry);
		this.syncProgramStatus();
		try {
			return await show();
		} finally {
			this.blockedRequests.delete(entry);
			this.syncProgramStatus();
		}
	}

	/**
	 * Ask what opening a conversation waits on, drawn even during a move: a
	 * move holds rendering until its conversation shows, and a question asked
	 * meanwhile must be seen. One asked over the loading screen returns to it.
	 */
	private async drawWhileAsking<T>(ask: () => Promise<T>): Promise<T> {
		this.releaseRendering();
		try {
			return await ask();
		} finally {
			// Still moving: rendering waits for the conversation again.
			if (this.store.moving !== undefined) this.holdRendering();
		}
	}

	/**
	 * The conversation's directory is sensitive and no workspace holds it
	 * (D17): yes registers it shared with paired devices, no registers it
	 * local to this host; dismissing it opens nothing.
	 */
	private async askWorkspaceRegistration(directory: string): Promise<"shared" | "local" | undefined> {
		const local = "No, register it for this computer only";
		const shared = "Yes, register it for paired devices too";
		// The safe answer comes first, so a keystroke meant for the editor cannot share the directory.
		const answer = await this.drawWhileAsking(() =>
			this.showExtensionSelector(
				`Register ${directory} as a Volt workspace? Paired devices with access to all workspaces could read files there`,
				[local, shared],
			),
		);
		return answer === shared ? "shared" : answer === local ? "local" : undefined;
	}

	/**
	 * A question the host opening the conversation asks before it is open: its
	 * project trust prompt, or a `project_trust` hook's dialog (P7-8b). It
	 * can show while the user types, so keys typed as a choice appears do not
	 * answer its selector: letters do not move the selection, and nothing but
	 * cancelling counts for its first moment (a confirmation puts "No" first,
	 * and the trust prompt lists its untrusting answers first itself).
	 */
	private askOpenRequest(request: HostPromptRequest, signal: AbortSignal): Promise<HostResponse | undefined> {
		return this.drawWhileAsking(() =>
			answerHostPrompt(this.hostPromptDialogs({ guardTyping: true }), request, signal),
		);
	}

	/** An extension asked to shut down: at once when the conversation is idle, else once it settles. */
	private onShutdownRequested(): void {
		this.shutdownRequested = true;
		if (!this.store.phase?.busy) void this.shutdown();
	}

	/** Apply what the conversation's resources and extensions provide: themes, autocomplete, and shortcuts. */
	private showSessionExtensions(): void {
		this.registerThemes();
		this.applyConfiguredTheme();
		this.setupAutocompleteProvider();
		this.setupExtensionShortcuts();
	}

	/**
	 * Register the themes the conversation loaded, as the `resources` query
	 * last listed them: the TUI loads each from its file. A theme without a
	 * file (one an SDK embedder supplies in memory) does not register.
	 */
	private registerThemes(): void {
		const themes: Theme[] = [];
		for (const listed of this.resources?.themes ?? []) {
			if (listed.path === undefined) continue;
			try {
				themes.push(loadThemeFromPath(listed.path));
			} catch {
				// The conversation reported the theme it could not load with its resources.
			}
		}
		setRegisteredThemes(themes);
	}

	/**
	 * Apply the theme the TUI shows, when another shows: the one an extension
	 * last asked for once the TUI has it, unless the user picked one here,
	 * else the one its settings name once it is registered.
	 */
	private applyConfiguredTheme(): void {
		const requested = this.localThemeOverride ? undefined : this.extensionTheme;
		const themeName =
			requested !== undefined && getAvailableThemes().includes(requested)
				? requested
				: this.settingsManager.getTheme();
		if (themeName === undefined) return;
		this.settingsView?.selector.releaseThemePreview();
		if (getCurrentThemeName() !== themeName) setTheme(themeName, true);
	}

	/** An extension asked the TUI to show a theme (`set_theme`): shown unless the user picked one here. */
	private applyExtensionTheme(themeName: string): void {
		this.extensionTheme = themeName;
		if (this.localThemeOverride) return;
		this.applyConfiguredTheme();
		this.ui.requestRender();
	}

	/**
	 * Apply a daemon-broadcast theme change (theme_set control request or an
	 * extension setTheme in a daemon-owned runtime) unless the user explicitly
	 * picked a theme in this TUI session.
	 */
	private applyDaemonThemeSnapshot(themeName: string): void {
		if (this.localThemeOverride) return;
		this.settingsView?.selector.releaseThemePreview();
		if (getCurrentThemeName() !== themeName) setTheme(themeName, true);
	}

	/**
	 * The footer's view of the conversation the TUI shows, from its store and
	 * catalogs; a review's usage shows in place of the conversation's own.
	 */
	private footerViewModel(): FooterViewModel {
		return footerViewModel(this.store, this.catalogs, {
			// Warnings are the host's settings: they show as its catalog holds them.
			contextWarningTokens:
				this.catalogs.settings?.warnings?.contextTokens ?? this.settingsManager.getContextWarningTokens(),
			phoneLabel: (count) => `📱 ${count}`,
		});
	}

	/** The plan state of the conversation the TUI shows, as its client fold holds it. */
	private planning(): PlanningState {
		return this.store.state.planning ?? DEFAULT_PLANNING_STATE;
	}

	/** Whether selecting a mode, which drops any goal, drops one that is not complete. A goal is only ever in Build mode. */
	private hasGoalToDrop(): boolean {
		const { goal } = this.planning();
		return goal !== undefined && goal.status !== "complete";
	}

	private applyFullscreenScrollbarSetting(mode = this.settingsManager.getFullscreenScrollbar()): void {
		this.fullscreenTranscript.setScrollbar(mode);
		this.planInspector.setFullscreenScrollbar(mode);
		this.planDetails?.setFullscreenScrollbar(mode);
		for (const view of this.workTabViews.values()) view.list.setScrollbar(mode);
	}

	/**
	 * Apply the TUI's settings to what shows: the scrollbar, the messages drawn (thinking blocks, images, and code
	 * indentation; in regular mode the terminal's scrollback too), finished turns, cursor, editor, and working directory
	 * report.
	 */
	private applyRuntimeSettings(): void {
		const settingsManager = this.settingsManager;
		this.applyFullscreenScrollbarSetting(settingsManager.getFullscreenScrollbar());
		this.hideThinkingBlock = settingsManager.getHideThinkingBlock();
		if (this.transcript.applyDisplaySettings() && this.chatContainer.hasScrollback) {
			this.chatContainer.requestReplay();
		}
		this.transcript.refold();
		this.ui.setShowHardwareCursor(settingsManager.getShowHardwareCursor());
		this.ui.setClearOnShrink(settingsManager.getClearOnShrink());
		const editorPaddingX = settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor.setPaddingX(editorPaddingX);
		this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
		this.syncWorkingDirectory();
	}

	/** The TUI's settings where its settings scope says: the settings files of its cwd, for its trust and profile. */
	private createDisplaySettings({ cwd, projectTrusted, profile }: TuiSettingsScope): SettingsManager {
		return SettingsManager.create(cwd, getAgentDir(), {
			projectTrusted,
			...(profile === undefined ? {} : { profile }),
		});
	}

	/**
	 * Where the conversation the store shows loads its project, as its client
	 * tells: the project of its cwd, as its host resolves it, and the project
	 * trust its host decided for it (`conversation_info`), and the settings
	 * profile (`settings`); undefined when the client could not tell.
	 */
	private async readSettingsScope(): Promise<ResolvedSettingsScope | undefined> {
		const client = this.store.client;
		try {
			const [info, settings] = await Promise.all([client.query("conversation_info"), client.query("settings")]);
			const { projectCwd, trustPath } = resolveConversationProject(getAgentDir(), info.cwd);
			return {
				cwd: projectCwd,
				trustPath,
				projectTrusted: info.projectTrusted,
				...(settings.profile === "" ? {} : { profile: settings.profile }),
			};
		} catch {
			return undefined;
		}
	}

	/**
	 * Read the TUI's settings again when the conversation changes its cwd, project trust, or profile.
	 * A profile change uses the same files: keep the manager so a reload cannot hide a failed save from flush().
	 */
	private async followSettings(scope: TuiSettingsScope, check?: SettingsCheck): Promise<boolean> {
		const current = this.settingsScope;
		const sameProject = current.cwd === scope.cwd && current.projectTrusted === scope.projectTrusted;
		if (
			sameProject &&
			current.profile === scope.profile &&
			this.settingsManager.getRequestedProfile() === scope.profile
		)
			return false;

		// Even a settings-only notification now needs the full display refresh, including if another check takes over.
		if (check) check.reason = !sameProject || check.reason === "move" ? "move" : "resources";
		this.retireSettings();
		if (sameProject) {
			const settings = this.settingsManager;
			// An explicit profile overrides an invalid default on disk. Clear it only after reading any repair,
			// since setActiveProfile(undefined) immediately applies the cached default.
			if (scope.profile !== undefined) settings.setActiveProfile(scope.profile);
			await settings.reload();
			if (settings !== this.settingsManager || (check && check !== this.settingsCheck)) return false;
			if (scope.profile === undefined) settings.setActiveProfile(undefined);
		} else {
			this.settingsManager = this.createDisplaySettings(scope);
		}
		this.settingsScope = scope;
		return true;
	}

	/** A covering question keeps its own focus. It will dismiss the retired view on return. */
	private retireSettings(): void {
		this.settingsGeneration++;
		const view = this.settingsView;
		if (!view || view.retired) return;
		view.retired = true;
		const restore = view.selector.releaseThemePreview();
		if (restore !== undefined) setTheme(restore, true);
		if (this.activeView.regularComponents.includes(view.selector)) view.dismiss();
	}

	/** A newer check takes over the wait as well as the result; an old connection may never answer. */
	private refreshSettings(reason: SettingsCheck["reason"]): void {
		// Don't install a selector built from a catalog request made before a reload or lost connection.
		if (!this.settingsView && (reason === "resources" || reason === "offline")) this.settingsOpening++;
		const previous = this.settingsCheck;
		if (previous && (reason === "settings" || (reason === "resources" && previous.reason === "move")))
			reason = previous.reason;
		const check = { reason, done: Promise.withResolvers<void>() };
		this.settingsCheck = check;
		previous?.done.resolve();
		if (reason === "offline") return;
		void this.updateSettings(check).finally(() => {
			if (this.settingsCheck === check) this.settingsCheck = undefined;
			check.done.resolve();
		});
	}

	private async updateSettings(check: SettingsCheck): Promise<void> {
		const readResources = () => this.store.client.query("resources").catch(() => undefined);
		const readingScope = this.readSettingsScope();
		const readingResources = check.reason === "settings" ? undefined : readResources();
		// Retire old controls as soon as the destination is known, independently of resource discovery.
		const scope = await readingScope;
		if (this.settingsCheck !== check) return;
		// An ordinary edit announces settings, too. Let its readback report a failure on the row,
		// but require another scope check before writing again. A lost or reloaded scope ends the view.
		this.settingsUnverified = !scope;
		if (!scope && check.reason !== "settings") this.retireSettings();
		const changed = scope !== undefined && (await this.followSettings(scope, check));
		const { reason } = check;
		if (this.settingsCheck !== check || reason === "settings") return;
		if (changed) this.applyRuntimeSettings();
		// A settings-only change (e.g. a remembered default profile) may have no subsequent reload.
		const resources = await (readingResources ?? readResources());
		if (this.settingsCheck !== check) return;
		if (resources !== undefined || changed) this.resources = resources;
		if (reason === "move") {
			if (scope && (changed || this.trustWarning)) this.renderProjectTrustWarningIfNeeded(scope);
			this.registerThemes();
			this.applyConfiguredTheme();
			if (resources !== undefined) this.showLoadReports("move");
			this.ui.requestRender();
			return;
		}
		if (!changed && reason === "resources") await this.settingsManager.reload();
		if (this.settingsCheck !== check) return;
		this.keybindings.reload();
		this.registerThemes();
		// The registry can announce the profile before the reload discovers its actual themes.
		if (this.settingsView && JSON.stringify(this.settingsView.themes) !== JSON.stringify(getAvailableThemes()))
			this.retireSettings();
		if (reason === "reconnect") return;
		const themeName = this.settingsManager.getTheme();
		if (themeName !== undefined) {
			this.settingsView?.selector.releaseThemePreview();
			const result = setTheme(themeName, true);
			if (!result.success) {
				this.showError(`Failed to load theme "${themeName}": ${result.error}\nFell back to dark theme.`);
			}
		} else {
			// The rows name keys, which the reload may have changed; a theme redraws them itself.
			this.ui.invalidate();
		}
		if (!changed) this.applyRuntimeSettings();
		this.setupAutocompleteProvider();
		this.updateEditorBorderColor();
		this.ui.requestRender();
	}

	/** What the store changed: draw it. */
	private onStoreChange(change: TuiStoreChange): void {
		// Only a committed fold or a real snapshot chooses a model. Resync temporarily clears the fold.
		if (change.type === "entries" || change.type === "reset") {
			const { model } = this.store.state;
			const previous = this.settingsModel;
			this.settingsModel = model;
			if (
				(change.type === "reset" && !change.sameLog) ||
				previous?.provider !== model?.provider ||
				previous?.modelId !== model?.modelId
			) {
				// Also reject a command still waiting for the display settings, before it has read the model.
				this.settingsOpening++;
				this.retireSettings();
			}
		}
		switch (change.type) {
			case "live":
				this.liveView.apply(change);
				if (!this.connected || this.store.conversation === undefined) return;
				// A lost connection ended what the tab observed; the live state is sent whole once it is back.
				if (change.reset) this.workTab?.reconnected();
				if (change.reset || change.items.some((item) => "key" in item && item.key === "work_directory")) {
					this.updateTerminalTitle();
					this.syncWorkingDirectory();
				}
				this.transcript.sync(change.items);
				this.syncStatus();
				return;
			case "entries":
				if (!this.connected || this.store.conversation === undefined) return;
				this.transcript.sync();
				for (const entry of change.entries) if (entry.type === "compaction") this.showCompacted(entry);
				this.showQueueIfChanged();
				this.syncStatus();
				return;
			case "reset":
				// Before the client connected, the conversation shows once it did.
				if (!this.connected) return;
				if (change.sameLog) {
					this.transcript.refresh();
					this.showQueueIfChanged();
					this.syncStatus();
				} else {
					// Nothing the TUI drew of another log holds for this one, even under the same conversation id.
					this.showConversation({ afresh: true });
					void this.refreshInput();
					this.refreshSettings("move");
				}
				return;
			case "moving":
				// The live state and the catalog of the conversation the client left are not its own anymore.
				this.liveView.apply({ reset: true, items: [] });
				this.input.clear();
				this.movingSince ??= Date.now();
				this.leaveConversation("move");
				return;
			case "changed":
				if (change.catalog === "resources") {
					this.refreshExtensionContributions();
					if (this.connected) this.refreshSettings("resources");
				} else if (change.catalog === "intents" && this.connected) {
					void this.refreshInput();
				} else if (change.catalog === "settings" && this.connected) {
					this.refreshSettings("settings");
				}
				return;
			case "ended":
				this.retireSettings();
				this.settingsCheck?.done.resolve();
				this.settingsCheck = undefined;
				this.liveView.apply({ reset: true, items: [] });
				this.syncStatus();
				if (change.reason === "lost") void this.endLostConversation();
				return;
		}
	}

	/**
	 * The conversation is open again after a lost connection, which resets nothing the TUI read of it. When it goes
	 * on in another folder, its own being gone (#1871), the TUI reads again what depends on the folder: the catalogs
	 * its status reads, the commands, and its own settings.
	 */
	private async followReopenedFolder(): Promise<void> {
		const { conversation, client } = this.store;
		const known = this.catalogs.conversationInfo;
		if (!this.connected || known === undefined) return;
		const info = await client.query("conversation_info").catch(() => undefined);
		if (info === undefined || info.cwd === known.cwd || this.store.conversation !== conversation) return;
		this.catalogs.refresh("models", "settings", "conversation_info");
		void this.refreshInput();
		this.refreshSettings("move");
	}

	/**
	 * Show the conversation the store shows as the TUI's: what its extensions
	 * contribute, its status and plan, and its transcript, `afresh` in a
	 * cleared chat (another log: a conversation the client moved to, or one
	 * recreated under the same id) or, at startup, after the resources it loaded
	 * and the changelog. What was said while it opened goes below that.
	 * Rendering resumes once it shows.
	 */
	private showConversation(options: ConversationDisplayOptions): void {
		this.movingSince = undefined;
		const said = this.rowsBeforeOpening === undefined ? [] : this.chatContainer.takeAfter(this.rowsBeforeOpening);
		this.rowsBeforeOpening = undefined;
		this.quitConfirmation = undefined;
		this.lastSigintTime = 0;
		this.clearWorkSummaryTimer();
		this.clearPromptCacheAlertTimer();
		this.workSummary = undefined;
		this.closeWorkTabs();
		this.applyRuntimeSettings();
		this.showSessionExtensions();
		if (!options.afresh) {
			this.showLoadedResources({ force: false });
			this.showStartupNoticesIfNeeded();
		}
		this.followWork();
		this.closePlanDetails();
		// A conversation the TUI moved to is a fresh presentation, so a ready plan is offered again.
		this.readyPlanFocusKey = undefined;
		this.revealedCompletedPlanId = undefined;
		// A goal that ended before this conversation showed, or in the one it was copied from, is no news.
		this.followedGoal = undefined;
		this.shownFold = this.store.state;
		this.refreshPlanningUi();
		this.syncStatus();
		this.updateTerminalTitle();
		this.renderTranscript(options);
		for (const row of said) this.chatContainer.addChild(row);
		this.updatePendingMessagesDisplay();
		this.ui.requestRender(true);
		this.releaseRendering();
		this.showHostWait({});
		this.endOpeningScreen();
	}

	/**
	 * The TUI leaves the conversation it shows: its client moves, or the TUI
	 * quits. Rendering stops until the next conversation shows; what the TUI
	 * showed for the conversation's extensions and work is released. What is
	 * said from here on goes below the next conversation's history.
	 */
	private leaveConversation(reason: "move" | "dispose"): void {
		this.holdRendering();
		// While moving, settings stay in front but have no conversation to edit. The next snapshot retires them.
		if (reason === "dispose") this.retireSettings();
		this.settingsCheck?.done.resolve();
		this.settingsCheck = undefined;
		this.leaveWorkViews();
		this.closeWorkTabs();
		this.unsubscribeWorkSource?.();
		this.unsubscribeWorkSource = undefined;
		this.stopWorkTicker();
		// The status of the conversation left behind stops showing.
		this.syncStatus();
		this.clearWorkSummaryTimer();
		// A conversation that was switched to another provider's model warned of extra usage that the next one may draw on.
		if (this.shownFold !== undefined && this.shownFold.model?.provider !== "anthropic") {
			this.reported.delete(ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
		}
		this.shownFold = undefined;
		this.resetExtensionUI();
		// Before the client connected, nothing shows yet: all that was said since the start stays.
		if (this.connected) this.rowsBeforeOpening = this.chatContainer.children.length;
		// What is said from here on starts a line of its own: the last one goes with the history above it.
		this.lastStatusSpacer = undefined;
		this.lastStatusText = undefined;
	}

	/**
	 * Hold rendering until the next conversation shows, so the one the TUI
	 * leaves is not drawn half released. The loading screen covers it instead,
	 * and goes on animating: the one that shows already, or, when the move
	 * takes long, the opening screen. One that shows already and ends before
	 * the move does holds rendering from then on (`showLoadingScreen`).
	 */
	private holdRendering(): void {
		if (this.coversMove()) {
			// The client moves on while the opening screen ends: it stays.
			if (this.opening?.ending) this.showOpeningScreen();
			return;
		}
		if (this.loading !== undefined) return;
		this.sessionRenderSuspension ??= this.ui.suspendRendering();
		this.openingTimer ??= setTimeout(() => {
			this.openingTimer = undefined;
			if (this.store.moving !== undefined && this.loading === undefined && !this.isShuttingDown) {
				this.showOpeningScreen();
			}
		}, OPENING_SCREEN_DELAY_MS).unref();
	}

	/** Draw again, when `holdRendering` holds it. */
	private releaseRendering(): void {
		clearTimeout(this.openingTimer);
		this.openingTimer = undefined;
		const suspension = this.sessionRenderSuspension;
		this.sessionRenderSuspension = undefined;
		suspension?.release();
	}

	/**
	 * Show the full-screen loading animation over `message`, with the keyboard
	 * on `focus`. The function it returns ends the load: the conversation
	 * shows again, with the keyboard on the editor unless told otherwise, once
	 * the animation has shown its first snap. A dialog opened meanwhile stays,
	 * and returns to the conversation.
	 */
	private showLoadingScreen(
		message: string,
		focus: Component,
		forceRender = true,
	): (focus?: Component) => Promise<void> {
		const load = { since: Date.now() };
		this.loading = load;
		this.loadingScreen.start(message);
		this.activateView(this.loadingView, focus, forceRender);
		return async (restoreFocus) => {
			const remaining = LOADING_MIN_VISIBLE_MS - (Date.now() - load.since);
			if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining).unref());
			// A later load took the screen over, or the TUI stopped.
			if (this.loading !== load) return;
			this.loading = undefined;
			this.loadingScreen.stop();
			if (this.activeView === this.loadingView) {
				// The client still moves, so the conversation is half released. Where the opening screen itself ends that
				// early, the status area is to show.
				if (this.store.moving !== undefined && this.opening?.load !== load) this.holdRendering();
				this.activateView(this.conversationView, restoreFocus ?? this.editor);
			}
		};
	}

	/** Whether the loading screen shows for a move that takes long. */
	private coversMove(): boolean {
		return this.opening !== undefined && this.loading === this.opening.load;
	}

	/**
	 * A move takes long: show the loading screen until a conversation shows. It
	 * says how long the move takes and that the interrupt key leads back
	 * (`showHostWait`); the editor keeps the keyboard. A dialog the user has
	 * open stays in front, and returns to the screen.
	 */
	private showOpeningScreen(): void {
		// The transcript viewer has a renderer of its own, which regular mode returns to only from there.
		this.closeTranscriptViewer();
		const front = { view: this.activeView, focus: this.ui.getFocusedComponent() };
		const end = this.showLoadingScreen("Switching conversations", this.editor);
		if (this.loading !== undefined) this.opening = { load: this.loading, end, ending: false };
		if (front.view !== this.conversationView && front.view !== this.loadingView) {
			this.activateView(front.view, front.focus);
		}
		// Only now that the screen covers the conversation, which is half released.
		this.releaseRendering();
		this.showHostWait({});
	}

	/**
	 * End the opening screen, when it shows: the move ended, or the status area says what the client waits for. A ready
	 * plan is offered only over the conversation, so again once that shows.
	 */
	private endOpeningScreen(): void {
		const opening = this.opening;
		if (opening === undefined || opening.ending) return;
		opening.ending = true;
		void opening.end().then(() => {
			// The next move took the screen over, or the TUI stopped.
			if (this.opening !== opening) return;
			this.opening = undefined;
			if (this.activeView === this.conversationView && this.store.moving === undefined && !this.isShuttingDown) {
				this.refreshPlanningUi();
			}
		});
	}

	/** What gives the client's move up, when it can be; the opening screen says so. */
	private setGiveUpMove(giveUp: (() => void) | undefined): void {
		this.giveUpMove = giveUp;
		this.showHostWait({});
	}

	/** The interrupt key on the opening screen: give the move up and go back to the conversation left, while that is possible. */
	private goBackFromMove(): void {
		const giveUp = this.giveUpMove;
		if (giveUp === undefined) return;
		const intent = this.store.client.moveCause?.intent;
		this.setGiveUpMove(undefined);
		this.showStatus(GIVEN_UP_MOVES.get(intent ?? "") ?? "Opening the conversation was cancelled");
		this.store.giveUpMove();
		giveUp();
	}

	/**
	 * Draw the store's transcript, `afresh` in a cleared chat, with its user
	 * messages in the editor's history, the project trust warning, and how
	 * often the conversation was compacted.
	 */
	private renderTranscript(options: ConversationDisplayOptions): void {
		if (options.afresh) this.transcript.showAnotherLog();
		else this.transcript.show();
		for (const entry of this.store.transcript()) {
			const message = entry.type === "message" ? entry.payload?.message : undefined;
			if (message?.role !== "user") continue;
			const text =
				typeof message.content === "string"
					? message.content
					: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
			if (text) this.editor.addToHistory?.(text);
		}
		this.trustWarning = undefined;
		this.renderProjectTrustWarningIfNeeded(options.scope);
		const compactionCount = this.store.state.entries.filter((entry) => entry.type === "compaction").length;
		if (compactionCount > 0) {
			const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
			this.showStatus(`Session compacted ${times}`);
		}
	}

	/**
	 * A compaction committed while the TUI showed the conversation: the
	 * transcript now starts from it, and its summary shows where the
	 * conversation goes on.
	 */
	private showCompacted(entry: Extract<ProjectedEntry, { type: "compaction" }>): void {
		const payload = entry.payload;
		if (!payload) return;
		this.chatContainer.addChild(new Spacer(1));
		const summary = new CompactionSummaryMessageComponent(
			createCompactionSummaryMessage(payload.summary, payload.tokensBefore, entry.timestamp),
			this.getMarkdownThemeWithSettings(),
			readCompactionOutcome(payload.fromHook ? undefined : payload.details),
		);
		summary.setExpanded(this.toolOutputExpanded);
		this.chatContainer.addChild(summary);
		this.ui.requestRender();
	}

	/**
	 * The conversation's extensions changed (enabled, disabled, or reloaded):
	 * the transcript is projected afresh, so a disabled extension's
	 * presentations no longer show. Their commands and shortcuts follow the
	 * intents catalog, which changed with them.
	 */
	private refreshExtensionContributions(): void {
		if (!this.connected) return;
		this.store.resync();
		this.ui.requestRender();
	}

	private writeExitError(text: string): void {
		// The native launcher keeps its terminal raw, where a line feed alone does not return to the first column.
		if (this.view) this.view.terminal.write(text.replaceAll("\n", "\r\n"));
		else process.stderr.write(text);
	}

	private async handleFatalRuntimeError(
		prefix: string,
		error: unknown,
		options?: { unsentDraft?: string },
	): Promise<void> {
		const message = error instanceof Error ? error.message : String(error);
		stopThemeWatcher();
		// The terminal keeps the failure for the user to find, rather than clearing Volt's status.
		this.exitProgramStatus = { state: "error", app: PROGRAM_STATUS_APP };
		this.stop();
		// Print the error only here: stopping the TUI can render the conversation one last time.
		this.writeExitError(`${prefix}: ${message}\n`);
		const unsentDraft = options?.unsentDraft?.trim();
		if (unsentDraft) {
			// The editor dies with the process; hand the draft back for copying.
			this.writeExitError(`Unsent input (not submitted before volt exited):\n${unsentDraft}\n`);
		}
		if (this.view) {
			this.isShuttingDown = true;
			await this.disposeRuntimeHost().catch(() => {});
			return this.view.finish(1);
		}
		process.exit(1);
	}

	/**
	 * The work a tool call started, as the TUI's store holds it: a background
	 * job, live, with its newest output as the `work_output` query read it.
	 */
	private toolCallWork(toolCallId: string): ToolCardWork[] {
		const now = Date.now();
		return this.work.itemsOfToolCall(toolCallId).map((view) => {
			const { item, live } = view;
			const text =
				item.outcome === undefined
					? (live?.progress?.text ?? item.progress?.text)
					: (item.error ?? item.result?.summary);
			const detail = live?.detail ?? item.detail;
			// This may start a read, so whether one is under way is asked after it.
			const output = this.work.newestOutput(view);
			return {
				workId: item.workId,
				title: item.title,
				status: item.outcome ?? (view.suspended ? "suspended" : item.state),
				...(view.startedAt === undefined
					? {}
					: { elapsedMs: Math.max(0, (view.finishedAt ?? now) - view.startedAt) }),
				...(text === undefined ? {} : { text }),
				...(detail === undefined ? {} : { detail }),
				...(output ? { output } : {}),
				...(this.work.readingOutput(item.workId) ? { reading: true } : {}),
			};
		});
	}

	/**
	 * Bind the extensions' shortcuts the intents catalog lists, off the TUI's
	 * reserved keys: each key invokes its intent through the TUI's client.
	 * What the TUI's own commands and keys take shows with the loaded
	 * resources.
	 */
	private setupExtensionShortcuts(): void {
		const shortcutDiagnostics = this.extensionShortcuts.bind(this.input.catalog.shortcuts);
		this.inputDiagnostics = [
			...this.input.commandConflicts(new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name))),
			...shortcutDiagnostics,
		];
		this.defaultEditor.onExtensionShortcut = (data: string) => {
			const intent = this.extensionShortcuts.intentFor(data);
			if (intent === undefined) return false;
			if (isKeyRelease(data) || isKeyRepeat(data)) return true;
			// Invoke async, without blocking input.
			this.input.invokeShortcut(intent).catch((error: unknown) => {
				this.showError(`Shortcut failed: ${error instanceof Error ? error.message : String(error)}`);
			});
			return true;
		};
	}

	/** What follows the "Working..." of {@link getWorkingSweep}. */
	private getWorkingLoaderMessage(): string {
		if (this.turnStartedAt === undefined) return "";
		const elapsed = formatDuration(Date.now() - this.turnStartedAt, { wholeSeconds: true });
		return `(${elapsed}${this.mainKeyHint(` · ${keyText("app.interrupt")} to interrupt`)})`;
	}

	/** `hint`, which names a key of the editor, where the editor has the keyboard: a work tab takes or ignores that key. */
	private mainKeyHint(hint: string): string {
		return this.workTab ? "" : hint;
	}

	private compactionMessage(): string {
		const reason = this.shownPhase?.compaction?.reason;
		const cancelHint = this.mainKeyHint(` (${keyText("app.interrupt")} to cancel)`);
		if (reason === "manual") return `Compacting context...${cancelHint}`;
		return `${reason === "overflow" ? "Context overflow detected, " : ""}Auto-compacting...${cancelHint}`;
	}

	private branchSummaryMessage(): string {
		return `Summarizing branch...${this.mainKeyHint(` (${keyText("app.interrupt")} to cancel)`)}`;
	}

	/** Write what the dock shows again after a work tab opened or closed; a retry's label follows with its next second. */
	private refreshDockHints(): void {
		this.loadingAnimation?.setMessage(this.getWorkingLoaderMessage());
		this.autoCompactionLoader?.setMessage(this.compactionMessage());
		this.branchSummaryLoader?.setMessage(this.branchSummaryMessage());
		this.updatePendingMessagesDisplay();
	}

	private startWorkingElapsedTicker(): void {
		this.stopWorkingElapsedTicker();
		this.workingElapsedTimer = setInterval(() => {
			this.loadingAnimation?.setMessage(this.getWorkingLoaderMessage());
		}, 1000);
	}

	private stopWorkingElapsedTicker(): void {
		if (this.workingElapsedTimer) {
			clearInterval(this.workingElapsedTimer);
			this.workingElapsedTimer = undefined;
		}
	}

	private activeEditorBorderToken(): ThemeColor {
		if (this.isBashMode) return "bashMode";
		if (this.planning().mode === "plan") return "planMode";
		switch (this.store.state.thinkingLevel || "off") {
			case "minimal":
				return "thinkingMinimal";
			case "low":
				return "thinkingLow";
			case "medium":
				return "thinkingMedium";
			case "high":
				return "thinkingHigh";
			case "xhigh":
			case "max":
				return "thinkingXhigh";
			default:
				return "thinkingOff";
		}
	}

	private getWorkingSweep(): LoaderIndicatorOptions {
		return createWorkingSweep("Working...", workingSweepColor(this.activeEditorBorderToken()));
	}

	private createWorkingLoader(): Loader {
		return new Loader(
			this.ui,
			(spinner) => theme.fg("accent", spinner),
			(text) => theme.fg("muted", text),
			this.getWorkingLoaderMessage(),
			this.getWorkingSweep(),
		);
	}

	private clearTurnDoneAlertTimer(): void {
		if (!this.turnDoneAlertTimer) return;
		clearTimeout(this.turnDoneAlertTimer);
		this.turnDoneAlertTimer = undefined;
	}

	/**
	 * A run ended or, as `goal` says, the goal it belonged to: alert once the conversation is idle, unless `silent`,
	 * when the user stopped it or the goal goes on.
	 */
	private scheduleTurnDoneAlert(silent: boolean, goal?: GoalEnd): void {
		this.clearTurnDoneAlertTimer();
		if (this.settingsManager.getTurnDoneAlert() === "off" || silent || this.shutdownRequested) {
			return;
		}
		this.scheduleTurnDoneAlertTimer(0, goal);
	}

	private clearPromptCacheAlertTimer(): void {
		if (this.promptCacheAlertTimer) clearTimeout(this.promptCacheAlertTimer);
		this.promptCacheAlertTimer = undefined;
		this.promptCacheAlertAt = undefined;
	}

	/** The prompt-cache retention of the conversation the TUI shows, as its live state holds it. */
	private promptCacheStatus(): Extract<LiveValue, { kind: "prompt_cache" }>["promptCache"] {
		const value = this.store.value("prompt_cache");
		return value?.kind === "prompt_cache" ? value.promptCache : null;
	}

	/** When idle keepalive ends, alert through the turn-done channel that the cache will now lapse. */
	private schedulePromptCacheAlert(): void {
		const status = this.promptCacheStatus();
		const until = status?.kind === "retained" ? status.keepAliveUntil : undefined;
		if (until === this.promptCacheAlertAt) return;
		this.clearPromptCacheAlertTimer();
		if (until === undefined || this.settingsManager.getTurnDoneAlert() === "off") return;
		this.promptCacheAlertAt = until;
		this.promptCacheAlertTimer = setTimeout(
			() => {
				this.promptCacheAlertTimer = undefined;
				this.promptCacheAlertAt = undefined;
				const mode = this.settingsManager.getTurnDoneAlert();
				if (mode === "off" || this.shutdownRequested || this.isShuttingDown || this.runActive()) return;
				if (this.ui.terminal.focusState === "focused") return;
				const current = this.promptCacheStatus();
				if (current?.kind !== "retained" || current.expiresAt === undefined) return;
				const remaining = current.expiresAt - Date.now();
				if (remaining <= 0) return;
				if (mode === "notify") {
					const dir = path.basename(this.catalogs.conversationInfo?.cwd ?? "");
					this.ui.terminal.notify("Volt", `Prompt cache expires in ${Math.ceil(remaining / 60_000)}m · ${dir}`);
				} else {
					this.ui.terminal.alert();
				}
			},
			Math.max(0, until - Date.now()),
		);
		this.promptCacheAlertTimer.unref?.();
	}

	private clearWorkSummaryTimer(): void {
		if (!this.workSummaryTimer) return;
		clearTimeout(this.workSummaryTimer);
		this.workSummaryTimer = undefined;
	}

	/** After settlement, record how long the operation ran and when it finished unless new work starts first. */
	private scheduleWorkSummary(): void {
		this.clearWorkSummaryTimer();
		const summary = this.workSummary;
		this.workSummary = undefined;
		if (!summary || summary.aborted || this.shutdownRequested) return;
		const doneAt = Date.now();
		const text = `Worked for ${formatDuration(doneAt - summary.startedAt, { wholeSeconds: true })} · done ${formatClockTime(doneAt)}`;
		this.workSummaryTimer = setTimeout(() => {
			this.workSummaryTimer = undefined;
			if (this.isShuttingDown || this.runActive() || this.store.phase?.compaction !== undefined) return;
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new Text(theme.fg("dim", text), 1, 0));
			this.ui.requestRender();
		}, WORK_SUMMARY_IDLE_MS);
	}

	private scheduleTurnDoneAlertTimer(delayMs: number, goal: GoalEnd | undefined): void {
		this.turnDoneAlertTimer = setTimeout(() => {
			this.turnDoneAlertTimer = undefined;
			if (this.settingsManager.getTurnDoneAlert() === "off" || this.shutdownRequested || this.isShuttingDown) {
				return;
			}
			const phase = this.store.phase;
			if (phase?.run !== undefined || phase?.compaction !== undefined || phase?.retry !== undefined) {
				this.scheduleTurnDoneAlertTimer(TURN_DONE_ALERT_BUSY_RETRY_MS, goal);
				return;
			}

			// Skip the alert when the terminal reports that it is focused - the user
			// is already looking at it. Terminals without focus reporting stay
			// "unknown" and keep alerting as before.
			if (this.ui.terminal.focusState === "focused") {
				return;
			}

			if (this.settingsManager.getTurnDoneAlert() === "notify") {
				const dir = path.basename(this.catalogs.conversationInfo?.cwd ?? "");
				const status =
					goal !== undefined
						? `Goal ${goal}`
						: planReady(this.planning())
							? "Plan ready for approval"
							: "Finished responding";
				this.ui.terminal.notify("Volt", `${status} · ${dir}`);
			} else {
				this.ui.terminal.alert();
			}
		}, delayMs);
	}

	/**
	 * Reset the TUI's UI for the extensions of a conversation it leaves:
	 * pending dialogs, completions, and shortcuts. Status, panels, title, and
	 * the dialogs of the live state stay with the live view, which follows the
	 * live state of the conversation the TUI shows.
	 */
	private resetExtensionUI(): void {
		this.leaveWorkViews();
		this.dismissPendingExtensionDialogs();
		this.clearTurnDoneAlertTimer();
		this.clearPromptCacheAlertTimer();
		this.leavePanels();
		this.setupAutocompleteProvider();
		this.defaultEditor.onExtensionShortcut = undefined;
		this.extensionShortcuts.clear();
	}

	/** Lay out the rows around the editor: a blank line, then the panels above it; the panels below it. */
	private renderWidgets(): void {
		if (!this.widgetContainerAbove || !this.widgetContainerBelow) return;
		this.widgetContainerAbove.clear();
		this.widgetContainerAbove.addChild(new Spacer(1));
		this.widgetContainerAbove.addChild(this.panels.aboveEditor);
		this.widgetContainerBelow.clear();
		this.widgetContainerBelow.addChild(this.panels.belowEditor);
		this.ui.requestRender();
	}

	/** Whether sidebar panels show in fullscreen's sidebar; otherwise they show above the editor. */
	private showsPanelSidebar(): boolean {
		return (
			this.ui.mode === "fullscreen" &&
			this.ui.terminal.columns >= PANEL_SIDEBAR_MIN_TERMINAL_COLUMNS &&
			this.mainView?.isTerminalSplit() !== true
		);
	}

	/** Show, update, or remove an extension panel under its live key. */
	private setExtensionPanel(key: string, panel: Parameters<UiPanels["set"]>[1]): void {
		try {
			this.panels.set(key, panel);
		} catch (error) {
			this.showError(`Extension panel ${key}: ${error instanceof Error ? error.message : String(error)}`);
		}
		// Focus in the panels follows what they show now.
		if (this.ui.getFocusedComponent() === this.panelFocus) {
			const focusables = this.panels.focusables(this.panelMode());
			if (focusables.length === 0) this.leavePanels();
			else this.panelFocus.setChildren(focusables);
		}
		this.ui.requestRender();
	}

	private panelMode(): TuiMode {
		return this.showsPanelSidebar() ? "fullscreen" : "regular";
	}

	/** Give the keyboard to the panels' first action, form, or tree; false when they show none. */
	private focusPanels(): boolean {
		const focusables = this.panels.focusables(this.panelMode());
		if (focusables.length === 0) return false;
		this.panelFocus.setChildren(focusables);
		if (!this.panelFocus.enterFocus(1)) return false;
		this.ui.setFocus(this.panelFocus);
		this.ui.requestRender();
		return true;
	}

	/** Give the keyboard back to the editor when the panels have it. */
	private leavePanels(): void {
		if (this.ui.getFocusedComponent() !== this.panelFocus) return;
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	}

	private createLiveView(): TuiLiveView {
		return new TuiLiveView({
			showRequest: (request, signal) =>
				this.blockedWhile(blockedKindOf(request, this.signIn !== undefined), () =>
					this.showLiveRequest(request, signal),
				),
			showProviderAuth: (request, signal) => this.blockedWhile("auth", () => this.showProviderAuth(request, signal)),
			answer: (requestId, response) => this.store.client.answer(requestId, response),
			setPanel: (key, panel) => this.setExtensionPanel(key, panel),
			setTitle: (title) => {
				this.extensionTitle = title;
				if (title === undefined) this.updateTerminalTitle();
				else this.writeTerminalTitle(title);
			},
			notify: (level, message, source, detail) => this.showNotice(level, message, source, detail),
			setEditorText: (text) => this.editor.setText(text),
			setTheme: (themeName) => this.applyExtensionTheme(themeName),
			// Pasted as one bracketed paste: text that ended the paste could type keys into the editor.
			insertEditorText: (text) => this.editor.handleInput(`\x1b[200~${stripTerminalControls(text)}\x1b[201~`),
			editorText: () => this.editor.getExpandedText?.() ?? this.editor.getText(),
			workDetached: (workId) => this.showWorkEnd(workId),
			liveValue: (key) => this.store.value(key),
		});
	}

	/**
	 * Show a dialog or approval of the live state until the user answers it or
	 * the live view closes it: the answer, or undefined when it closed without one.
	 */
	private async showLiveRequest(request: HostRequest, signal: AbortSignal): Promise<HostResponse | undefined> {
		const options = { signal, live: true, ...("timeoutMs" in request ? { timeout: request.timeoutMs } : {}) };
		switch (request.kind) {
			case "select":
			case "confirm":
				return answerHostPrompt(this.hostPromptDialogs({ guardTyping: false }), request, signal);
			case "input": {
				// What the provider login this TUI runs asks shows in its sign-in dialog, below the page to open.
				const signIn = this.signIn === undefined ? undefined : this.signInView;
				if (signIn) {
					const answer = await Promise.race([
						signIn.dialog
							.showPrompt(request.title, request.placeholder, { secret: request.secret === true })
							.then(
								(value): HostResponse => ({ value }),
								(): HostResponse => ({ cancelled: true }),
							),
						new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined))),
					]);
					return signal.aborted ? undefined : answer;
				}
				return answerHostPrompt(this.hostPromptDialogs({ guardTyping: false }), request, signal);
			}
			case "editor": {
				const value = await this.showExtensionEditor(request.title, request.prefill, options);
				if (signal.aborted) return undefined;
				return value === undefined ? { cancelled: true } : { value };
			}
			case "approval": {
				const details = [request.message, request.commandPreview ? `Command: ${request.commandPreview}` : undefined]
					.filter((line): line is string => line !== undefined && line.length > 0)
					.join("\n\n");
				const outcome = await this.showExtensionSelectorOutcome(
					`${request.title}\n${details}`,
					["Yes", "No"],
					options,
				);
				if (outcome.kind === "dismissed") return undefined;
				return { decision: outcome.kind === "answered" && outcome.value === "Yes" ? "approved" : "denied" };
			}
			case "form":
			case "dialog":
				return this.showHostRequestDialog(request, options);
			case "user_input": {
				// The request_user_input tool's questions, in the conversation with keyboard focus.
				const response = await promptUserInput(
					(create) => this.mountUserInputDialog(create),
					{ questions: request.questions },
					signal,
				);
				if (signal.aborted) return undefined;
				return response.status === "answered" || response.status === "skipped"
					? { status: response.status, answers: response.answers }
					: { cancelled: true };
			}
			default:
				// MCP authorization is not shown in the TUI; a provider sign-in shows beside the queue
				// (showProviderAuth), and the editor answers `editor_text` at once.
				return undefined;
		}
	}

	/** Show a form or dialog request until it is answered, cancelled, or dismissed by `options.signal`. */
	private showHostRequestDialog(
		request: Extract<HostRequest, { kind: "form" | "dialog" }>,
		options: TuiDialogOptions,
	): Promise<HostResponse | undefined> {
		return new Promise((resolve) => {
			if (options.signal?.aborted) {
				resolve(undefined);
				return;
			}
			const restore = { view: this.activeView, focus: this.ui.getFocusedComponent() };
			let settled = false;
			let component: HostFormDialogComponent | HostDialogComponent | undefined;
			const settle = (response: HostResponse | undefined): void => {
				if (settled) return;
				settled = true;
				options.signal?.removeEventListener("abort", dismiss);
				component?.dispose();
				this.activateView(restore.view, restore.focus ?? this.editor);
				resolve(response);
			};
			const dismiss = (): void => settle(undefined);
			const cancel = (): void => settle({ cancelled: true });
			options.signal?.addEventListener("abort", dismiss, { once: true });
			this.leaveWorkViews();
			const dialogOptions = { tui: this.ui, ...(options.timeout === undefined ? {} : { timeout: options.timeout }) };
			component =
				request.kind === "form"
					? new HostFormDialogComponent(request, (values) => settle({ values }), cancel, dialogOptions)
					: new HostDialogComponent(request, (value) => settle({ value }), cancel, {
							...dialogOptions,
							intents: createClientIntentSink({
								client: () => this.store.client,
								onError: (message) => this.showError(message),
							}),
						});
			this.activateView(
				component instanceof HostDialogComponent
					? this.createQuestionView(component)
					: this.createDedicatedView(component),
				component,
			);
		});
	}

	/**
	 * Show a notice of the host or an extension: info dimmed with its
	 * styling, warnings and errors in their color. An extension's error with
	 * detail, its runtime's error and stack, names the extension.
	 */
	private showNotice(
		level: "info" | "warning" | "error",
		message: UiNodeStyledText,
		source: string | undefined,
		detail: string | undefined,
	): void {
		if (this.heldNotices) {
			this.heldNotices.push([level, message, source, detail]);
			return;
		}
		if (source === HOST_NOTICE_SOURCE) this.reported.add(styledTextToPlain(message));
		if (level === "error" && detail !== undefined && source !== undefined && source !== HOST_NOTICE_SOURCE) {
			this.showExtensionError(source, styledTextToPlain(message), detail);
			return;
		}
		if (level === "info") this.showEventLine(renderStyledText(message, TUI_SEMANTIC_THEME, "muted"));
		else this.showExtensionNotify(styledTextToPlain(message), level);
	}

	/** Show the held notices, in the order they arrived, and hold none from here on. */
	private showHeldNotices(): void {
		const held = this.heldNotices ?? [];
		this.heldNotices = undefined;
		for (const [level, message, source, detail] of held) this.showNotice(level, message, source, detail);
	}

	/** An extension's runtime error, and its stack dimmed and indented. */
	private showExtensionError(extensionId: string, error: string, stack: string): void {
		this.chatContainer.addChild(
			new Text(
				theme.fg(
					"error",
					`Extension "${stripTerminalControls(extensionId)}" error: ${stripTerminalControls(error)}`,
				),
				1,
				0,
			),
		);
		const stackLines = stack
			.split("\n")
			.slice(1) // The first line repeats the message.
			.map((line) => theme.fg("dim", `  ${stripTerminalControls(line).trim()}`))
			.join("\n");
		if (stackLines) this.chatContainer.addChild(new Text(stackLines, 1, 0));
		this.ui.requestRender();
	}

	/**
	 * Work whose executor detached ended: when it finished and nothing else
	 * reports its end (it delivers no notice, and no tool call waits on it),
	 * a line of its own says how.
	 */
	private showWorkEnd(workId: string): void {
		const item = this.work.item(workId);
		if (item?.outcome === undefined || item.delivery !== "none" || item.toolCallId !== undefined) return;
		const line = workOutcomeLine(item);
		if (line.warning) this.showWarning(line.text);
		else this.showEventLine(line.text);
	}

	/** Follow the work of the conversation the TUI shows: the footer's work line, the work tabs, and the queued notices. */
	private followWork(): void {
		this.unsubscribeWorkSource?.();
		this.unsubscribeWorkSource = this.work.subscribe(() => {
			this.workStatus.invalidate();
			this.syncWorkTabs();
			this.updatePendingMessagesDisplay();
			this.workRowsCoalescer.update(undefined);
			this.ui.requestRender();
		});
		this.workRows = new Map();
		this.showToolCallWork();
	}

	/**
	 * Tool calls show the work they started live: a row reads its work again
	 * when it changed, and every second while it runs. The footer's work list
	 * draws again every second while it shows the elapsed time of open work.
	 */
	private showToolCallWork(): void {
		const shown = new Map<string, string>();
		const running = new Set<string>();
		let timed = false;
		for (const view of this.work.items()) {
			const { item, live } = view;
			if (item.outcome === undefined && !view.suspended && view.startedAt !== undefined) timed = true;
			if (item.toolCallId === undefined) continue;
			if (item.outcome === undefined) running.add(item.toolCallId);
			// Its row shows its newest output: read it again as soon as it may have changed.
			this.work.newestOutput(view);
			const state = [
				item.workId,
				item.state,
				item.outcome,
				item.updatedOrdinal,
				live?.progress?.text,
				live?.output?.bytes,
				this.work.outputVersion(item.workId),
			];
			shown.set(item.toolCallId, `${shown.get(item.toolCallId) ?? ""}${JSON.stringify(state)}`);
		}
		const changed = new Set<string>();
		for (const [toolCallId, state] of shown) if (this.workRows.get(toolCallId) !== state) changed.add(toolCallId);
		for (const toolCallId of this.workRows.keys()) if (!shown.has(toolCallId)) changed.add(toolCallId);
		this.workRows = shown;
		if (changed.size > 0) {
			this.transcript.invalidateWork(changed);
			this.ui.requestRender();
		}
		this.stopWorkTicker();
		if (running.size > 0 || timed) {
			this.workTicker = setInterval(() => {
				if (running.size > 0) this.transcript.invalidateWork(running);
				this.ui.requestRender();
			}, 1000);
			this.workTicker.unref?.();
		}
	}

	private stopWorkTicker(): void {
		if (this.workTicker !== undefined) clearInterval(this.workTicker);
		this.workTicker = undefined;
	}

	/**
	 * Settle every pending extension dialog as dismissed, newest first so view
	 * restoration unwinds in reverse opening order.
	 */
	private dismissPendingExtensionDialogs(): void {
		for (const dismiss of [...this.pendingExtensionDialogs].reverse()) dismiss();
	}

	/**
	 * Show a selector for extensions.
	 */
	private showExtensionSelector(
		title: string,
		options: string[],
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return this.showExtensionSelectorOutcome(title, options, opts).then((outcome) =>
			outcome.kind === "answered" ? outcome.value : undefined,
		);
	}

	/**
	 * The dialogs host prompts show in (`answerHostPrompt`), closed by the
	 * live view or their signal; `guardTyping` selectors can show while the
	 * user types.
	 */
	private hostPromptDialogs(options: { guardTyping: boolean }): HostPromptDialogs {
		return {
			select: (title, labels, dialogOptions) =>
				this.showExtensionSelectorOutcome(title, [...labels], {
					...dialogOptions,
					live: true,
					guardTyping: options.guardTyping,
				}),
			input: (title, placeholder, dialogOptions) =>
				this.showExtensionInputOutcome(title, placeholder, { ...dialogOptions, live: true }),
		};
	}

	private showExtensionSelectorOutcome(
		title: string,
		options: string[],
		opts?: TuiDialogOptions,
	): Promise<HostPromptOutcome> {
		return new Promise((resolve) => {
			if (opts?.signal?.aborted) {
				resolve({ kind: "dismissed" });
				return;
			}

			this.leaveWorkViews();
			// A live host question can open over a local selector. Each returns to what it covered.
			const restore = {
				view: this.activeView,
				focus: this.ui.getFocusedComponent(),
				selector: this.extensionSelector,
			};
			let settled = false;
			const settle = (outcome: HostPromptOutcome) => {
				if (settled) return;
				settled = true;
				opts?.signal?.removeEventListener("abort", dismiss);
				this.pendingExtensionDialogs.delete(dismiss);
				selector.dispose();
				this.extensionSelector = restore.selector;
				this.activateView(restore.view, restore.focus ?? this.editor);
				resolve(outcome);
			};
			const dismiss = () => settle({ kind: "dismissed" });
			opts?.signal?.addEventListener("abort", dismiss, { once: true });
			if (!opts?.live) this.pendingExtensionDialogs.add(dismiss);

			const selector = new ExtensionSelectorComponent(
				title,
				options,
				(value) => settle({ kind: "answered", value }),
				() => settle({ kind: "cancelled" }),
				{
					tui: this.ui,
					timeout: opts?.timeout,
					onToggleToolsExpanded: () => this.toggleToolOutputExpansion(),
					...(opts?.guardTyping === true ? { typingGuard: { ignoreInputMs: OPEN_QUESTION_TYPING_GUARD_MS } } : {}),
				},
			);

			this.extensionSelector = selector;
			this.activateView(this.createQuestionView(selector), selector);
		});
	}

	/**
	 * Show a confirmation dialog for extensions.
	 */
	private async showExtensionConfirm(
		title: string,
		message: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<boolean> {
		const result = await this.showExtensionSelector(`${title}\n${message}`, ["Yes", "No"], opts);
		return result === "Yes";
	}

	/**
	 * A session's working directory is gone (the host said why, `reason`):
	 * the current one when the user continues there, else undefined. A
	 * session of a daemon-managed worktree whose checkout is missing
	 * (`sessionCwd`, when known) never runs in another directory.
	 */
	private async continueInCurrentCwd(reason: string, sessionCwd: string | undefined): Promise<string | undefined> {
		if (sessionCwd !== undefined && isPathUnderWorktreesRoot(getAgentDir(), sessionCwd)) {
			this.showError(
				`This session ran in a daemon-managed worktree whose checkout is missing: ${sessionCwd}. ` +
					"Recreate the worktree (volt remote worktree add) or remove the session; refusing to open it in another directory.",
			);
			return undefined;
		}
		const cwd = (await this.sessions.info()).cwd;
		const confirmed = await this.showExtensionConfirm(
			"Session cwd not found",
			sessionCwd === undefined
				? `${reason}\n\ncontinue in current cwd\n${cwd}`
				: formatMissingSessionCwdPrompt({ sessionCwd, fallbackCwd: cwd }),
		);
		return confirmed ? cwd : undefined;
	}

	/**
	 * Show a text input for extensions.
	 */
	private showExtensionInput(
		title: string,
		placeholder?: string,
		opts?: TuiDialogOptions,
	): Promise<string | undefined> {
		return this.showExtensionInputOutcome(title, placeholder, opts).then((outcome) =>
			outcome.kind === "answered" ? outcome.value : undefined,
		);
	}

	private showExtensionInputOutcome(
		title: string,
		placeholder?: string,
		opts?: TuiDialogOptions,
	): Promise<HostPromptOutcome> {
		return new Promise((resolve) => {
			if (opts?.signal?.aborted) {
				resolve({ kind: "dismissed" });
				return;
			}

			let settled = false;
			const settle = (outcome: HostPromptOutcome) => {
				if (settled) return;
				settled = true;
				opts?.signal?.removeEventListener("abort", dismiss);
				this.pendingExtensionDialogs.delete(dismiss);
				this.hideExtensionInput();
				resolve(outcome);
			};
			const dismiss = () => settle({ kind: "dismissed" });
			opts?.signal?.addEventListener("abort", dismiss, { once: true });
			if (!opts?.live) this.pendingExtensionDialogs.add(dismiss);

			this.leaveWorkViews();
			this.extensionInputRestore = { view: this.activeView, focus: this.ui.getFocusedComponent() };
			this.extensionInput = new ExtensionInputComponent(
				title,
				placeholder,
				(value) => settle({ kind: "answered", value }),
				() => settle({ kind: "cancelled" }),
				{ tui: this.ui, timeout: opts?.timeout, secret: opts?.secret === true },
			);

			this.activateView(this.createDedicatedView(this.extensionInput), this.extensionInput);
		});
	}

	/**
	 * Hide the extension input.
	 */
	private hideExtensionInput(): void {
		this.extensionInput?.dispose();
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.extensionInput = undefined;
		const restore = this.extensionInputRestore;
		this.extensionInputRestore = undefined;
		if (restore) this.activateView(restore.view, restore.focus ?? this.editor);
		else {
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		}
	}

	/**
	 * Show a multi-line editor for extensions (with Ctrl+G support).
	 */
	private showExtensionEditor(title: string, prefill?: string, opts?: TuiDialogOptions): Promise<string | undefined> {
		return new Promise((resolve) => {
			if (opts?.signal?.aborted) {
				resolve(undefined);
				return;
			}

			let settled = false;
			const settle = (value: string | undefined) => {
				if (settled) return;
				settled = true;
				opts?.signal?.removeEventListener("abort", dismiss);
				this.pendingExtensionDialogs.delete(dismiss);
				this.hideExtensionEditor();
				resolve(value);
			};
			const dismiss = () => settle(undefined);
			opts?.signal?.addEventListener("abort", dismiss, { once: true });
			if (!opts?.live) this.pendingExtensionDialogs.add(dismiss);

			this.leaveWorkViews();
			this.extensionEditorRestore = { view: this.activeView, focus: this.ui.getFocusedComponent() };
			this.extensionEditor = new ExtensionEditorComponent(
				this.ui,
				this.keybindings,
				title,
				prefill,
				(value) => settle(value),
				dismiss,
			);

			this.activateView(this.createDedicatedView(this.extensionEditor), this.extensionEditor);
		});
	}

	/**
	 * Hide the extension editor.
	 */
	private hideExtensionEditor(): void {
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.extensionEditor = undefined;
		const restore = this.extensionEditorRestore;
		this.extensionEditorRestore = undefined;
		if (restore) this.activateView(restore.view, restore.focus ?? this.editor);
		else {
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		}
	}

	/**
	 * Show a notification for extensions.
	 */
	private showExtensionNotify(message: string, type?: "info" | "warning" | "error"): void {
		if (type === "error") {
			this.showError(message);
		} else if (type === "warning") {
			this.showWarning(message);
		} else {
			this.showStatus(message);
		}
	}

	/**
	 * Show the request_user_input dialog `create` builds in the conversation,
	 * with keyboard focus, until it answers; the editor and its draft stay as
	 * they are. Rejects when the TUI dismisses its pending dialogs first.
	 */
	private mountUserInputDialog(create: UserInputDialogFactory): Promise<UserInputResponse> {
		this.leaveWorkViews();
		const previousView = this.activeView;
		const previousFocus = this.ui.getFocusedComponent();
		return new Promise((resolve, reject) => {
			let mounted = false;
			let closed = false;
			const finish = (): boolean => {
				if (closed) return false;
				closed = true;
				this.pendingExtensionDialogs.delete(dismiss);
				if (mounted) {
					this.editorContainer.clear();
					this.editorContainer.addChild(this.editor);
					this.activateView(previousView, previousFocus ?? this.editor, false);
				}
				return true;
			};
			const dismiss = (): void => {
				if (finish()) reject(new Error("The question was dismissed before it was answered"));
			};
			const dialog = create(this.ui, theme, this.keybindings, (response) => {
				if (finish()) resolve(response);
			});
			// Answered (cancelled) while it was built: it never shows.
			if (closed) return;
			this.pendingExtensionDialogs.add(dismiss);
			mounted = true;
			// The question stays in the conversation with its status, footer, and plan pane.
			this.editorContainer.clear();
			this.editorContainer.addChild(dialog);
			this.activateView(this.conversationView, dialog);
		});
	}

	private createScratchDirectory(prefix: string): string {
		const directoryPath = createPrivateTempDirectorySync(path.join(os.tmpdir(), prefix));
		this.scratchDirectories.add(directoryPath);
		return directoryPath;
	}

	private removeScratchDirectory(directoryPath: string): void {
		try {
			fs.rmSync(directoryPath, { recursive: true, force: true });
			this.scratchDirectories.delete(directoryPath);
			if (this.lspTraceScratchDirectory === directoryPath) {
				this.lspTraceScratchDirectory = undefined;
			}
		} catch {
			// Cleanup is retried during shutdown.
		}
	}

	private cleanupAllScratchDirectories(): void {
		this.dismissImageLightbox?.();
		this.draftImages.clear();
		this.syncEditorAtomicMarkers();
		this.pastedImagePaths.clear();
		for (const directoryPath of [...this.scratchDirectories]) {
			this.removeScratchDirectory(directoryPath);
		}
	}

	/** Stop the language server trace `/lsp trace` started, and remove its scratch file. */
	private async closeLspTrace(): Promise<void> {
		if (this.lspTracing) {
			this.lspTracing = false;
			// A client that moves would hold it until it is connected again.
			if (this.movingSince === undefined) {
				await this.store.client.intent("lsp.set_trace", { path: null }).catch(() => undefined);
			}
		}
		if (this.lspTraceScratchDirectory) {
			this.removeScratchDirectory(this.lspTraceScratchDirectory);
		}
	}

	// =========================================================================
	// Key Handlers
	// =========================================================================

	private setupKeyHandlers(): void {
		// Set up handlers on defaultEditor - they use this.editor for text access
		// so they work correctly regardless of which editor is active
		this.defaultEditor.onEscape = () => {
			// The client moves: nothing runs here to stop. A move that takes long is given up on its screen
			// (`setupGlobalInputRouting`).
			if (this.store.moving !== undefined) return;
			const target = this.connected ? this.input.interruptible() : undefined;
			if (target !== undefined) {
				this.runKeyAction(() => this.interrupt(target));
			} else if (this.isBashMode) {
				this.editor.setText("");
				this.isBashMode = false;
				this.updateEditorBorderColor();
			} else if (!this.editor.getText().trim()) {
				// Double-escape with empty editor triggers /tree, /fork, or nothing based on setting
				const action = this.settingsManager.getDoubleEscapeAction();
				if (action !== "none") {
					const now = Date.now();
					if (now - this.lastEscapeTime < 500) {
						if (action === "tree") {
							this.showTreeSelector();
						} else {
							this.showUserMessageSelector();
						}
						this.lastEscapeTime = 0;
					} else {
						this.lastEscapeTime = now;
					}
				}
			}
		};

		// Register app action handlers
		this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
		this.defaultEditor.onCtrlD = () => this.handleCtrlD();
		this.defaultEditor.onAction("app.suspend", () => this.handleCtrlZ());
		this.defaultEditor.onAction("app.thinking.cycle", () => this.runKeyAction(() => this.cycleThinkingLevel()));
		this.defaultEditor.onAction("app.mode.toggle", () => this.runKeyAction(() => this.toggleAgentMode()));
		this.defaultEditor.onAction("app.model.cycleForward", () => this.runKeyAction(() => this.cycleModel("forward")));
		this.defaultEditor.onAction("app.model.cycleBackward", () =>
			this.runKeyAction(() => this.cycleModel("backward")),
		);

		this.setupGlobalInputRouting();
		this.defaultEditor.onAction("app.model.select", () => this.runKeyAction(() => this.handleModelCommand()));
		this.defaultEditor.onAction("app.tools.expand", () => {
			this.toggleToolOutputExpansion();
			this.showToggleInViewer();
		});
		this.defaultEditor.onAction("app.thinking.toggle", () => {
			this.toggleThinkingBlockVisibility();
			this.showToggleInViewer();
		});
		this.defaultEditor.onAction("app.turns.expand", () => {
			this.toggleFinishedTurns();
			this.showToggleInViewer();
		});
		this.defaultEditor.onAction("app.editor.external", () => this.runKeyAction(() => this.openExternalEditor()));
		this.defaultEditor.onAction("app.message.followUp", () => this.runKeyAction(() => this.handleFollowUp()));
		this.defaultEditor.onAction("app.message.dequeue", () => this.runKeyAction(() => this.handleDequeue()));
		this.defaultEditor.onAction("app.session.new", () => this.runKeyAction(() => this.handleClearCommand()));
		this.defaultEditor.onAction("app.session.tree", () => this.showTreeSelector());
		this.defaultEditor.onAction("app.session.fork", () => this.showUserMessageSelector());
		this.defaultEditor.onAction("app.session.resume", () => this.showSessionSelector());

		let previousEditorText = this.editor.getText();
		this.defaultEditor.onChange = (text, change) => {
			if (text !== previousEditorText) {
				this.lastSigintTime = 0;
				// Keep intent while composing /quit, including completion whitespace,
				// and through submission. Other drafts or deletion withdraw that intent.
				if (
					change?.submittedText !== "/quit" &&
					(!"/quit".startsWith(text.trim()) || !text.startsWith(previousEditorText))
				)
					this.quitConfirmation = undefined;
				previousEditorText = text;
			}
			const wasBashMode = this.isBashMode;
			const hadText = this.editorHasText;
			this.isBashMode = text.trimStart().startsWith("!");
			this.editorHasText = text.length > 0;
			if (wasBashMode !== this.isBashMode || (this.runActive() && hadText !== this.editorHasText)) {
				this.updateEditorBorderColor();
			}
		};

		// Handle dropped local image paths in pasted text
		this.defaultEditor.onPaste = (text) => this.handleEditorPaste(text);

		// Handle clipboard image paste (triggered on Ctrl+V)
		this.defaultEditor.onPasteImage = () => {
			this.handleClipboardImagePaste();
		};
	}

	private setupGlobalInputRouting(): void {
		this.globalInputUnsubscribe?.();
		this.globalInputUnsubscribe = this.ui.addInputListener((data) => {
			// The opening screen takes the interrupt key before the editor it covers, whose completions would take it first.
			// It is taken as long as the screen shows, so it stops nothing in a conversation not seen yet.
			if (
				this.coversMove() &&
				this.activeView === this.loadingView &&
				!this.ui.hasOverlay() &&
				this.keybindings.matches(data, "app.interrupt")
			) {
				if (!isKeyRelease(data) && !isKeyRepeat(data)) this.goBackFromMove();
				return { consume: true };
			}
			// Tab from an empty editor goes to the extension panels' actions, forms, and trees.
			if (
				this.keybindings.matches(data, "tui.focus.next") &&
				!isKeyRelease(data) &&
				this.activeView === this.conversationView &&
				this.ui.getFocusedComponent() === this.editor &&
				this.editor.getText().length === 0 &&
				!this.defaultEditor.isShowingAutocomplete() &&
				this.focusPanels()
			) {
				return { consume: true };
			}
			if (
				this.keybindings.matches(data, "app.work.subagents") &&
				this.ui.mode === "fullscreen" &&
				this.activeView === this.conversationView &&
				this.offersWorkTabs() &&
				(this.subagentOverlay?.isFocused() || (!this.ui.hasOverlay() && this.workTabStrip.agents().length > 0))
			) {
				if (!isKeyRelease(data) && !isKeyRepeat(data)) this.toggleSubagentPicker();
				return { consume: true };
			}
			if (this.keybindings.matches(data, "app.work.tab.next")) {
				if (this.subagentOverlay?.isFocused()) {
					if (isKeyRelease(data) || isKeyRepeat(data)) return { consume: true };
					this.closeSubagentPicker();
				}
				const next = this.nextWorkTab();
				if (next !== undefined) {
					if (!isKeyRelease(data) && !isKeyRepeat(data)) this.selectWorkTab(next);
					return { consume: true };
				}
			}
			if (this.keybindings.matches(data, "app.work.open")) {
				if (!isKeyRelease(data) && !isKeyRepeat(data)) {
					if (this.workOverlay?.isFocused()) this.workInspector?.handleInput(data);
					else this.showWorkInspector();
				}
				return { consume: true };
			}
			if (this.keybindings.matches(data, "app.images.inspect")) {
				if (!isKeyRelease(data) && !isKeyRepeat(data)) {
					if (this.imageLightboxOverlay?.isFocused()) this.dismissImageLightbox?.();
					else if (!this.ui.hasOverlay() && this.activeView === this.conversationView) this.showImageLightbox();
				}
				return { consume: true };
			}
			if (!this.keybindings.matches(data, "app.debug")) return undefined;
			if (!isKeyRelease(data) && !isKeyRepeat(data)) {
				this.runKeyAction(() => this.handleDebugCommand());
			}
			return { consume: true };
		});
	}

	private setupPlanPaneInputRouting(): void {
		this.planPaneInputUnsubscribe?.();
		this.planPaneInputUnsubscribe = this.ui.addInputListener((data) => {
			if (this.planHasNoRoom && !isKeyRelease(data)) this.setPlanHasNoRoom(false);
			if (
				isKeyRelease(data) ||
				this.activeView !== this.conversationView ||
				!this.keybindings.matches(data, "app.plan.togglePane")
			) {
				return undefined;
			}
			const focused = this.ui.getFocusedComponent();
			if (
				focused !== this.planInspector &&
				focused !== this.planDetails &&
				(focused === null || !this.editorContainer.children.includes(focused))
			) {
				return undefined;
			}
			this.togglePlanPaneFocus();
			return { consume: true };
		});
	}

	private async handleRightClickPaste(): Promise<void> {
		const target = this.renderer.getFocusedComponent();
		const handleInput = target?.handleInput;
		if (!target || !handleInput) return;
		try {
			const text = await readClipboardText();
			if (this.renderer.getFocusedComponent() !== target) return;
			if (text) {
				handleInput.call(target, `\x1b[200~${text}\x1b[201~`);
				this.ui.requestRender();
				return;
			}
			if (target === this.editor) {
				await this.handleClipboardImagePaste();
			}
		} catch {
			// Clipboard paste is best-effort.
		}
	}

	private syncEditorAtomicMarkers(): void {
		const markers = this.draftImages.allMarkers();
		this.defaultEditor.setAtomicMarkers(markers);
		if (this.editor !== this.defaultEditor) {
			this.editor.setAtomicMarkers?.(markers);
		}
	}

	private insertImageMarkers(markers: readonly string[]): void {
		if (markers.length === 0) return;
		this.editor.insertTextAtCursor?.(markers.join(" "));
	}

	private handleEditorPaste(text: string): boolean {
		if (text === "") {
			void this.handleClipboardImagePaste();
			return true;
		}
		const cwd = this.input.catalog.cwd ?? process.cwd();
		const files = resolveDroppedImageFiles(text, cwd);
		if (!files || files.length === 0) return false;
		this.attachDroppedImages(files);
		return true;
	}

	private attachDroppedImages(files: readonly DroppedImageFile[]): void {
		const attachments = files.map((file) => this.draftImages.addFile(file));
		this.syncEditorAtomicMarkers();
		this.insertImageMarkers(attachments.map((attachment) => attachment.marker));
		for (const attachment of attachments) {
			probeDraftAttachmentDimensions(attachment, () => this.ui.requestRender());
		}
		this.ui.requestRender();
	}

	private async handleClipboardImagePaste(): Promise<void> {
		let scratchDirectory: string | undefined;
		try {
			const image = await readClipboardImage();
			if (!image) {
				return;
			}

			scratchDirectory = this.createScratchDirectory("volt-clipboard-");
			const ext = extensionForImageMimeType(image.mimeType) ?? "png";
			const filePath = path.join(scratchDirectory, `image.${ext}`);
			const bytes = Buffer.from(image.bytes);
			writePrivateNewFileSync(filePath, bytes);

			const probed = probeImageBytes(bytes);
			const attachment = this.draftImages.addFile({
				filePath,
				label: `clipboard.${ext}`,
				mimeType: image.mimeType,
				sizeBytes: bytes.byteLength,
				...(probed ? { dimensions: { widthPx: probed.widthPx, heightPx: probed.heightPx } } : {}),
			});
			this.syncEditorAtomicMarkers();
			this.insertImageMarkers([attachment.marker]);
			this.pastedImagePaths.add(filePath);
			this.ui.requestRender();
		} catch {
			if (scratchDirectory) {
				this.removeScratchDirectory(scratchDirectory);
			}
			// Silently ignore clipboard errors (may not have permission, etc.)
		}
	}

	/**
	 * Scan submitted prompt text for draft image markers and image file paths
	 * and load them as attachments. Returns undefined for text-only models.
	 */
	private async collectPromptImages(
		text: string,
		model: RpcCatalogModel | undefined,
		draftImages?: ReadonlyMap<string, DraftImageAttachment>,
	): Promise<ImageContent[] | undefined> {
		if (!mayAttachImages(text, this.pastedImagePaths, draftImages)) return undefined;
		let result: Awaited<ReturnType<typeof collectPromptImageAttachments>>;
		try {
			result = await collectPromptImageAttachments(
				text,
				this.input.catalog.cwd ?? process.cwd(),
				model,
				this.pastedImagePaths,
				draftImages,
			);
		} catch {
			return undefined;
		}
		if (!result) {
			return undefined;
		}
		if (result.attachedPaths.length > 0) {
			const names = result.attachedPaths.map((filePath) => path.basename(filePath));
			this.showStatus(`[attached ${names.join(", ")} as image${names.length > 1 ? "s" : ""}]`);
		}
		if (result.cappedPaths.length > 0) {
			this.showWarning(
				`Only the first ${MAX_PROMPT_IMAGE_ATTACHMENTS} images were attached; ${result.cappedPaths.length} more left as plain text.`,
			);
		}
		if (result.failedPaths.length > 0) {
			this.showWarning(
				`Could not attach ${result.failedPaths.map((filePath) => path.basename(filePath)).join(", ")} (unreadable or too large); left as plain text.`,
			);
		}
		return result.images.length > 0 ? result.images : undefined;
	}

	private setupEditorSubmitHandler(): void {
		const submit = async (text: string): Promise<void> => {
			text = text.trim();
			if (!text) return;
			// Whatever the user sends goes to the end of the conversation, which then follows new output.
			this.fullscreenTranscript.scrollToEnd();

			// Local inspection never enters prompt admission or the foreground wait queue.
			if (text === "/work") {
				this.editor.setText("");
				this.showWorkInspector();
				return;
			}

			// Handle commands
			if (text === "/plan" || text === "/build") {
				this.editor.setText("");
				const mode = text === "/plan" ? "plan" : "build";
				try {
					await this.clientConnected.promise;
					await this.store.settled();
					const unchanged = this.planning().mode === mode;
					const dropsGoal = this.hasGoalToDrop();
					// The plan UI follows the mode as the client fold applies it; the transcript marks the switch.
					await this.store.client.intent("set_agent_mode", { mode });
					if (dropsGoal) this.showStatus(unchanged ? "Goal dropped; already in Build mode" : "Goal dropped");
					else if (unchanged) this.showStatus(mode === "plan" ? "Already in Plan mode" : "Already in Build mode");
				} catch (error: unknown) {
					this.showError(error instanceof Error ? error.message : String(error));
				}
				return;
			}
			if (/^\/goal(\s|$)/.test(text)) {
				this.editor.setText("");
				await this.handleGoalCommand(text);
				return;
			}
			if (text === "/plan-details") {
				this.editor.setText("");
				this.showPlanDetails();
				return;
			}
			if (text === "/plan-close") {
				await this.closePlan();
				return;
			}
			if (text === "/settings") {
				this.editor.setText("");
				await this.showSettingsSelector();
				return;
			}
			if (text === "/profile" || text.startsWith("/profile ")) {
				const profileName = text.startsWith("/profile ") ? text.slice(9).trim() : undefined;
				this.editor.setText("");
				await this.handleProfileCommand(profileName);
				return;
			}
			if (text === "/scoped-models") {
				this.editor.setText("");
				await this.showModelsSelector();
				return;
			}
			if (text === "/model" || text.startsWith("/model ")) {
				const searchTerm = text.startsWith("/model ") ? text.slice(7).trim() : undefined;
				this.editor.setText("");
				await this.handleModelCommand(searchTerm);
				return;
			}
			if (text === "/fast" || text.startsWith("/fast ")) {
				this.editor.setText("");
				await this.handleFastCommand(text);
				return;
			}
			if (text === "/export" || text.startsWith("/export ")) {
				this.editor.setText("");
				await this.handleExportCommand(text);
				return;
			}
			if (text === "/import" || text.startsWith("/import ")) {
				this.editor.setText("");
				await this.handleImportCommand(text);
				return;
			}
			if (text === "/share") {
				this.editor.setText("");
				await this.handleShareCommand();
				return;
			}
			if (text === "/copy") {
				this.editor.setText("");
				await this.handleCopyCommand();
				return;
			}
			if (text === "/name" || text.startsWith("/name ")) {
				this.editor.setText("");
				await this.handleNameCommand(text);
				return;
			}
			if (text === "/session") {
				this.editor.setText("");
				await this.handleSessionCommand();
				return;
			}
			if (text === "/usage") {
				this.editor.setText("");
				await this.handleUsageCommand();
				return;
			}
			if (text === "/lsp" || text.startsWith("/lsp ")) {
				this.editor.setText("");
				await this.handleLspCommand(text.startsWith("/lsp ") ? text.slice(5).trim() : undefined);
				return;
			}
			if (text === "/mcp" || text.startsWith("/mcp ")) {
				this.editor.setText("");
				await this.handleMcpCommand(text.startsWith("/mcp ") ? text.slice(5).trim() : undefined);
				return;
			}
			if (text === "/changelog") {
				this.handleChangelogCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/hotkeys") {
				this.handleHotkeysCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/transcript") {
				this.editor.setText("");
				const renderer = this.renderer;
				if (renderer.mode === "regular") {
					// Paint the cleared editor before the viewer saves the screen. Removing the suggestion
					// must not clear shell scrollback that the transcript cannot replay.
					const clearOnShrink = renderer.getClearOnShrink();
					renderer.setClearOnShrink(false);
					try {
						renderer.renderNow();
					} finally {
						renderer.setClearOnShrink(clearOnShrink);
					}
				}
				this.openTranscriptViewer();
				return;
			}
			if (text === "/redraw") {
				this.editor.setText("");
				if (this.renderer instanceof TuiMainScreen) this.renderer.replayScrollback();
				else this.ui.requestRender(true);
				return;
			}
			if (text === "/remote") {
				this.editor.setText("");
				await this.showRemoteControlCenter();
				return;
			}
			if (text === "/fork") {
				this.showUserMessageSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/clone") {
				this.editor.setText("");
				await this.handleCloneCommand();
				return;
			}
			if (text === "/tree") {
				this.showTreeSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/trust") {
				this.editor.setText("");
				await this.showTrustSelector();
				return;
			}
			if (text === "/worktree" || text.startsWith("/worktree ")) {
				const worktreeArgs = text === "/worktree" ? "" : text.slice("/worktree ".length).trim();
				this.editor.setText("");
				await this.handleWorktreeCommand(worktreeArgs);
				return;
			}
			if (text === "/store" || text.startsWith("/store ")) {
				const args = text === "/store" ? "" : text.slice(7).trim();
				this.editor.setText("");
				await this.packageCommands.handleStoreInteractiveCommand(args);
				return;
			}
			if (text === "/extensions" || text.startsWith("/extensions ")) {
				const extensionId = text.slice("/extensions".length).trim();
				this.editor.setText("");
				await this.packageCommands.handleExtensionsInteractiveCommand(extensionId);
				return;
			}
			if (text === "/login") {
				this.showOAuthSelector("login");
				this.editor.setText("");
				return;
			}
			if (text === "/logout") {
				this.showOAuthSelector("logout");
				this.editor.setText("");
				return;
			}
			if (text === "/clear") {
				this.editor.setText("");
				await this.handleClearCommand();
				return;
			}
			if (text === "/discard-stuck") {
				this.editor.setText("");
				await this.handleDiscardStuckCommand();
				return;
			}
			if (text === "/compact" || text.startsWith("/compact ")) {
				const customInstructions = text.startsWith("/compact ") ? text.slice(9).trim() : undefined;
				this.editor.setText("");
				await this.handleCompactCommand(customInstructions);
				return;
			}
			if (text === "/review" || text.startsWith("/review ")) {
				const reviewArgs = text.startsWith("/review ") ? text.slice(8) : "";
				this.editor.setText("");
				await this.handleReviewCommand(reviewArgs);
				return;
			}
			if (text === "/reload") {
				this.editor.setText("");
				await this.handleReloadCommand();
				return;
			}
			if (text === "/debug") {
				this.runKeyAction(() => this.handleDebugCommand());
				this.editor.setText("");
				return;
			}
			if (text === "/arminsayshi") {
				this.handleArminSaysHi();
				this.editor.setText("");
				return;
			}
			if (text === "/voltannouncement") {
				this.handleVoltAnnouncement();
				this.editor.setText("");
				return;
			}
			if (text === "/resume") {
				this.showSessionSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/quit") {
				this.editor.setText("");
				await this.requestQuit();
				return;
			}

			// Handle bash command (! for normal, !! for excluded from context): the host runs it.
			if (text.startsWith("!")) {
				const isExcluded = text.startsWith("!!");
				const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
				if (command) {
					await this.clientConnected.promise;
					await this.store.settled();
					if (this.input.bashRunning()) {
						this.showWarning(
							`A bash command is already running. Press ${keyText("app.interrupt")} to cancel it first.`,
						);
						this.putTextInEditor([text]);
						return;
					}
					this.editor.addToHistory?.(text);
					this.isBashMode = false;
					this.updateEditorBorderColor();
					try {
						await this.input.runBash(command, isExcluded);
					} catch (error) {
						this.showError(`Bash command failed: ${error instanceof Error ? error.message : "Unknown error"}`);
					}
					return;
				}
			}

			this.editor.addToHistory?.(text);
			// Typed while the conversation starts (its worker spawning): it goes out once the TUI is connected.
			if (!this.connected) this.showStatus(`Queued until the conversation is ready: ${text}`);
			await this.sendText(text, { followUp: false });
		};
		this.defaultEditor.onSubmit = async (text: string) => {
			try {
				const target = this.store.moving;
				// Quitting waits for no conversation.
				if (target === undefined || text.trim() === "/quit") {
					await submit(text);
					return;
				}
				if (!(await this.holdForMove(text, target))) return;
				// A command empties the editor as it starts, which holds what was typed since the line was sent.
				const draft = this.editor.getText();
				const submitted = submit(text);
				if (this.editor.getText() !== draft) this.editor.setText(draft);
				await submitted;
			} catch (error: unknown) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
		};
	}

	/**
	 * Hold a line sent while the client moves to `target` until a conversation
	 * shows; resolves whether that is the target, where the line goes then.
	 * When it is not, or none shows anymore, every held line returns to the
	 * editor: none was meant for the conversation the client left.
	 */
	private async holdForMove(text: string, target: string): Promise<boolean> {
		const line = { text };
		this.heldLines.push(line);
		await this.store.settled().catch(() => undefined);
		const index = this.heldLines.indexOf(line);
		if (index === -1) return false;
		if (this.store.conversation === target) {
			this.heldLines.splice(index, 1);
			return true;
		}
		this.putTextInEditor(this.heldLines.splice(0).map((held) => held.text));
		return false;
	}

	/**
	 * The conversation the TUI shows lost its log (`ended{lost}`): its session
	 * could not confirm a commit (a fence conflict, a missing session, or an
	 * outcome that could not be resolved), so it may no longer be the only
	 * writer of its log. The TUI disposes its host, which releases the
	 * session's lock, and exits. The store keeps what was committed; /resume
	 * reopens it.
	 */
	private async endLostConversation(): Promise<void> {
		if (this.isShuttingDown || this.endingLostSession) return;
		this.endingLostSession = true;
		this.connector.stopServing();
		const unsentDraft = this.editor.getText();
		// Pending dialogs settle as dismissed, so no caller waits on UI that is gone.
		this.resetExtensionUI();
		await this.disposeRuntimeHost().catch(() => {});
		const cause = this.lostCause?.message ?? "Its log could not be confirmed";
		await this.handleFatalRuntimeError(
			"Volt stopped this session because its saved state could not be confirmed",
			new Error(`${cause}. Run volt again and /resume the session to continue from what was saved.`),
			{ unsentDraft },
		);
	}

	/**
	 * Follow the store in the TUI's status: the working, retry, and compaction
	 * indicators, the turn-done alert, the work summary, and settlement from
	 * the run phase and the goal; the prompt-cache alert from the live
	 * prompt-cache value; and the plan, title, and editor border from the
	 * client fold.
	 * While the store shows no conversation (its client moves), nothing shows.
	 */
	private syncStatus(): void {
		this.syncPhase();
		this.syncFold();
		this.schedulePromptCacheAlert();
		this.ui.requestRender();
	}

	/** Whether a run of the conversation the TUI shows is active: from its start until it settles. */
	private runActive(): boolean {
		return this.store.phase?.run !== undefined;
	}

	private syncPhase(): void {
		const previous = this.shownPhase;
		const showing = this.store.conversation !== undefined;
		const phase = showing ? this.store.phase : undefined;
		this.shownPhase = phase;
		const run = phase?.run;
		const wasRun = previous?.run;
		if (run !== undefined && run.startedAt !== wasRun?.startedAt) this.runStarted(run.startedAt);
		if ((phase?.compaction === undefined) !== (previous?.compaction === undefined)) this.compactionChanged();
		const goal = showing ? this.followGoal(run !== undefined) : undefined;
		if (run === undefined && wasRun !== undefined) this.runEnded(showing, goal);
		else if (goal !== undefined) this.goalEndedBetweenTurns(goal);
		this.showPhaseIndicator(phase);
		this.syncProgramStatus();
		if (showing && previous?.busy === true && phase?.busy !== true) void this.settled();
	}

	/**
	 * Report the TUI's status to the terminal: blocked while a host request
	 * waits on the user, else, from the shown conversation, working (a run,
	 * compaction, work, or a goal is active), how its last run or work ended,
	 * or idle. A goal counts between its turns too, since `done` is an alert to
	 * the terminal. While none shows (the client moves or reconnects), the last
	 * status stands. It goes out as OSC 7501 when `terminal.programStatus` is
	 * on, and as its OSC 9;4 progress state when `terminal.showTerminalProgress`
	 * is on; the terminal title marks it either way.
	 */
	private syncProgramStatus(): void {
		if (this.programStatusFinal) return;
		const conversation = this.store.conversation;
		if (conversation !== undefined && conversation !== this.runOutcomeConversation) {
			// A run that ended in another conversation is not this one's, unless this one opens what it found.
			this.runOutcomeConversation = conversation;
			this.runOutcome = this.openingRunOutcome;
			this.openingRunOutcome = undefined;
			// Work that finished before it showed is no news.
			this.workFinishedOrdinal = this.newestWorkFinish();
		}
		if (conversation !== undefined) this.followFinishedWork();
		const phase = conversation === undefined ? undefined : this.store.phase;
		const workRunning = conversation !== undefined && this.input.workRunning();
		const shown =
			conversation === undefined
				? undefined
				: {
						working:
							phase?.run !== undefined ||
							phase?.compaction !== undefined ||
							workRunning ||
							this.input.goalActive(),
						outcome: this.runOutcome,
					};
		if (shown !== undefined) this.heldProgramStatus = programStatus({ blocked: [], shown, held: undefined });
		const status = programStatus({
			blocked: Array.from(this.blockedRequests, (request) => request.kind),
			shown,
			held: this.heldProgramStatus,
		});
		this.reportProgramStatus(this.settingsManager.getProgramStatus() ? status : undefined);
		this.reportedTerminalProgress = this.settingsManager.getShowTerminalProgress()
			? terminalProgressOf(status)
			: undefined;
		this.ui.setTerminalProgress(this.reportedTerminalProgress);
		this.titleStatus = status;
		this.updateTerminalTitle();
	}

	/**
	 * Work of the shown conversation (a review, a background job, a subagent,
	 * an approved host action) that finished since the last look sets how the
	 * last run ended, the newest finish deciding.
	 */
	private followFinishedWork(): void {
		let newest: ClientWorkItem | undefined;
		for (const item of this.store.state.work.values()) {
			const finished = item.finishedOrdinal;
			if (item.outcome === undefined || finished === undefined || finished <= this.workFinishedOrdinal) continue;
			if (newest === undefined || finished > (newest.finishedOrdinal ?? 0)) newest = item;
		}
		if (newest?.outcome === undefined) return;
		this.workFinishedOrdinal = newest.finishedOrdinal ?? this.workFinishedOrdinal;
		this.runOutcome = workRunOutcome(newest.outcome);
	}

	/** The newest work finish of the shown conversation, by its ordinal; 0 with none. */
	private newestWorkFinish(): number {
		let newest = 0;
		for (const item of this.store.state.work.values()) newest = Math.max(newest, item.finishedOrdinal ?? 0);
		return newest;
	}

	private reportProgramStatus(status: ProgramStatus | undefined): void {
		this.reportedProgramStatus = status;
		this.ui.setProgramStatus(status);
	}

	/**
	 * Report the command that resumes the shown conversation to the terminal
	 * (OSC 7577), when the terminal gave the TUI its token: from the catalogs,
	 * read again after each store reset (a move to another conversation) and
	 * each settings change (another profile). A conversation that is not stored
	 * clears it; while a catalog is unread, the last report stands.
	 */
	private syncProgramResume(): void {
		const token = this.options.programResumeToken;
		if (token === undefined || this.programResumeFinal) return;
		const update = programResumeOf({
			info: this.catalogs.conversationInfo,
			settings: this.catalogs.settings,
			token,
		});
		if (update.type === "keep") return;
		this.reportedProgramResume = update.type === "report" ? update.resume : undefined;
		this.ui.setProgramResume(this.reportedProgramResume);
	}

	/**
	 * Report the directory the shown conversation works in to the terminal
	 * (OSC 7), so a new tab or split opens there, when
	 * `terminal.reportWorkingDirectory` is on: the worktree the live
	 * `work_directory` value names while the agent works in one, else the
	 * starting directory from the catalogs, read again after each move to
	 * another conversation (`/resume`, `/worktree`). While the directory is
	 * unread, the last report stands; the TUI reports the process's own
	 * directory again when it stops (a quit or a suspend).
	 */
	private syncWorkingDirectory(): void {
		if (this.settingsManager.getReportWorkingDirectory()) {
			const cwd = shownWorkDirectory(this.store, this.catalogs)?.path;
			if (cwd === undefined) return;
			this.reportedWorkingDirectory = cwd;
		} else {
			this.reportedWorkingDirectory = undefined;
		}
		this.ui.setWorkingDirectory(this.reportedWorkingDirectory);
	}

	/** A run started: the working indicator times it from its start. */
	private runStarted(startedAt: number): void {
		this.resetQuit();
		this.turnStartedAt = startedAt;
		this.runOutcome = undefined;
		this.clearWorkSummaryTimer();
		this.workSummary = { startedAt, aborted: false };
		this.startWorkingElapsedTicker();
		this.updateEditorBorderColor(true);
	}

	/**
	 * How the goal that was active ended, told once and only while no run is on: the turn a goal ended in goes on with
	 * the report. Undefined while the goal is active, and without one.
	 */
	private followGoal(running: boolean): GoalEnd | undefined {
		const planning = this.planning();
		const ended = running || this.followedGoal === undefined ? undefined : goalEnd(planning, this.followedGoal);
		if (planning.goal?.status === "active") this.followedGoal = planning.goal.id;
		else if (!running) this.followedGoal = undefined;
		return ended;
	}

	/**
	 * A goal ended while no run was on whose end would say so. How its last turn ended says nothing about it: an
	 * extension can abort a turn and leave the goal active.
	 */
	private goalEndedBetweenTurns(goal: GoalEnd): void {
		if (goal === "stopped") {
			this.runOutcome = undefined;
			return;
		}
		this.runOutcome ??= "done";
		this.scheduleTurnDoneAlert(false, goal);
	}

	/**
	 * A run ended; `showing`: in the conversation the TUI shows, rather than one it left; `goal`: how the goal that was
	 * active ended meanwhile, if it did.
	 */
	private runEnded(showing: boolean, goal: GoalEnd | undefined): void {
		this.stopWorkingElapsedTicker();
		this.turnStartedAt = undefined;
		if (showing) {
			const stopReason = this.lastAssistantStopReason();
			const aborted = runOutcome(stopReason) === "aborted";
			if (this.workSummary) this.workSummary.aborted = aborted;
			// A stop that ends the wait for a retry leaves a failed response, so the goal says that the user did it.
			const interrupted = aborted || goal === "stopped";
			this.runOutcome = interrupted ? undefined : programStatusOutcome(stopReason);
			// An active goal goes on with another turn: its end alerts.
			this.scheduleTurnDoneAlert(interrupted || this.input.goalActive(), goal);
		}
		this.updateEditorBorderColor(false);
	}

	/** The stop reason of the newest assistant message of the transcript. */
	private lastAssistantStopReason(): AssistantMessage["stopReason"] | undefined {
		const transcript = this.store.transcript();
		for (let index = transcript.length - 1; index >= 0; index--) {
			const entry = transcript[index];
			const message = entry?.type === "message" ? entry.payload?.message : undefined;
			if (message?.role === "assistant") return message.stopReason;
		}
		return undefined;
	}

	/** A compaction started or ended: how it ended shows as the host's notice, its summary once its entry commits (showCompacted). */
	private compactionChanged(): void {
		// A compaction that starts after a run leaves nothing of its outcome unseen: it ends idle.
		if (this.shownPhase?.compaction !== undefined) this.runOutcome = undefined;
		this.resetQuit();
		this.clearWorkSummaryTimer();
	}

	/** The run settled: a ready plan is offered, the work summary waits, and a requested shutdown runs. */
	private async settled(): Promise<void> {
		this.resetQuit();
		// A plan submitted during the run is offered only now that the run has settled.
		const plan = this.planning().plan;
		if (plan?.phase === "ready") this.presentReadyPlan(plan);
		this.scheduleWorkSummary();
		await this.checkShutdownRequested();
	}

	/**
	 * Show the indicator `phase` calls for: a running compaction, a retry
	 * counting down to its attempt, or the working indicator of a run.
	 */
	private showPhaseIndicator(phase: PhaseValue | undefined): void {
		const retry = phase?.retry;
		const waiting = retry?.retryAt !== undefined && retry.retryAt > Date.now() ? retry : undefined;
		const wanted = phase?.compaction ? "compaction" : waiting ? "retry" : phase?.run ? "working" : undefined;
		if (wanted !== "working" && this.loadingAnimation) {
			this.loadingAnimation.stop();
			this.statusContainer.removeChild(this.loadingAnimation);
			this.loadingAnimation = undefined;
		}
		if (wanted !== "compaction" && this.autoCompactionLoader) {
			this.autoCompactionLoader.stop();
			this.statusContainer.removeChild(this.autoCompactionLoader);
			this.autoCompactionLoader = undefined;
		}
		if (wanted !== "retry" && this.retryLoader) {
			this.retryCountdown?.dispose();
			this.retryCountdown = undefined;
			this.retryLoader.stop();
			this.statusContainer.removeChild(this.retryLoader);
			this.retryLoader = undefined;
			this.retryShownFor = undefined;
		}
		switch (wanted) {
			case "working":
				if (!this.loadingAnimation) {
					this.loadingAnimation = this.createWorkingLoader();
					this.statusContainer.addChild(this.loadingAnimation);
				}
				return;
			case "compaction": {
				if (this.autoCompactionLoader) return;
				this.autoCompactionLoader = new Loader(
					this.ui,
					(spinner) => theme.fg("accent", spinner),
					(text) => theme.fg("muted", text),
					this.compactionMessage(),
				);
				this.statusContainer.addChild(this.autoCompactionLoader);
				return;
			}
			case "retry": {
				if (!waiting || this.retryShownFor === waiting.retryAt) return;
				this.retryShownFor = waiting.retryAt;
				const retryMessage = (seconds: number) =>
					`Retrying (${waiting.attempt}/${waiting.maxAttempts}) in ${seconds}s...${this.mainKeyHint(` (${keyText("app.interrupt")} to cancel)`)}`;
				const delayMs = Math.max(0, (waiting.retryAt ?? 0) - Date.now());
				if (this.retryLoader) {
					this.retryCountdown?.dispose();
				} else {
					this.retryLoader = new Loader(
						this.ui,
						(spinner) => theme.fg("warning", spinner),
						(text) => theme.fg("muted", text),
						retryMessage(Math.ceil(delayMs / 1000)),
					);
					this.statusContainer.addChild(this.retryLoader);
				}
				this.retryCountdown = new CountdownTimer(
					delayMs,
					this.ui,
					(seconds) => this.retryLoader?.setMessage(retryMessage(seconds)),
					() => {
						this.retryCountdown = undefined;
						// The attempt starts: the run's indicator shows again.
						this.showPhaseIndicator(this.shownPhase);
					},
				);
				return;
			}
			default:
				return;
		}
	}

	/** The client fold changed: the plan, the title, and the editor border follow it; the queue shows on its own (showQueueIfChanged). */
	private syncFold(): void {
		const previous = this.shownFold;
		if (this.store.conversation === undefined || previous === undefined) return;
		const state = this.store.state;
		if (state === previous) return;
		this.shownFold = state;
		if (state.planning !== previous.planning) this.handlePlanningStateChanged(this.planning());
		if (state.name !== previous.name) this.updateTerminalTitle();
		if (state.thinkingLevel !== previous.thinkingLevel) this.updateEditorBorderColor();
	}

	/**
	 * Show a status message in the chat.
	 *
	 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
	 * we update the previous status line instead of appending new ones to avoid log spam.
	 */
	private showStatus(message: string): void {
		const children = this.chatContainer.children;
		const last = children.length > 0 ? children[children.length - 1] : undefined;
		const secondLast = children.length > 1 ? children[children.length - 2] : undefined;

		if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
			this.lastStatusText.setText(theme.fg("dim", message));
			this.chatContainer.markDirty(this.lastStatusText);
			this.ui.requestRender();
			return;
		}

		const spacer = new Spacer(1);
		const text = new Text(theme.fg("dim", message), 1, 0);
		this.chatContainer.addChild(spacer);
		this.chatContainer.addChild(text);
		this.lastStatusSpacer = spacer;
		this.lastStatusText = text;
		this.ui.requestRender();
	}

	/**
	 * Say in the chat that something happened, in a dimmed line that stays, as a warning does. Only Volt's answers to a
	 * key or command replace each other (`showStatus`): the next of them starts a line of its own below this one.
	 */
	private showEventLine(message: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("dim", message), 1, 0));
		this.ui.requestRender();
	}

	private renderProjectTrustWarningIfNeeded(scope: ResolvedSettingsScope | undefined): void {
		const previous = this.trustWarning;
		// Regular mode may have committed the provisional warning above a resume or compaction notice.
		if (previous && this.chatContainer.hasScrollback) this.chatContainer.requestReplay();
		// Until the scope arrives, the previous settings tell us where to leave room, not what the new conversation trusts.
		const { cwd, projectTrusted } = scope ?? this.settingsScope;
		if (projectTrusted || !hasTrustRequiringProjectResources(cwd)) {
			if (previous) {
				if (previous.spacer) this.chatContainer.removeChild(previous.spacer);
				this.chatContainer.removeChild(previous.text);
				this.trustWarning = undefined;
			}
			return;
		}
		const ignored = "Project .volt resources and packages are ignored.";
		let message =
			scope === undefined
				? "Volt hasn't confirmed project trust for this conversation."
				: `This project is not trusted. ${ignored}`;
		if (scope?.trustPath !== undefined) {
			try {
				const saved = new ProjectTrustStore(getAgentDir()).getEntry(scope.trustPath);
				if (saved?.decision) {
					message = `Trust is already saved, but this conversation is still untrusted. ${ignored}\n${SAVED_TRUST_GUIDANCE}`;
				} else {
					message += " Use /trust to save a trust decision.";
				}
			} catch {
				// If the store is unreadable, report only the conversation's current restriction.
			}
		}
		const warning = theme.fg("warning", message);
		if (previous) {
			previous.text.setText(warning);
			this.chatContainer.markDirty(previous.text);
			return;
		}
		const spacer = this.chatContainer.children.length > 0 ? new Spacer(1) : undefined;
		const text = new Text(warning, 1, 0);
		if (spacer) this.chatContainer.addChild(spacer);
		this.chatContainer.addChild(text);
		this.trustWarning = { spacer, text };
	}

	// =========================================================================
	// Key handlers
	// =========================================================================

	private handleCtrlC(): void {
		const now = Date.now();
		if (this.editor.getText().length === 0 && (now - this.lastSigintTime < 500 || this.hasQuitConfirmation(now))) {
			this.runKeyAction(() => this.requestQuit());
		} else {
			this.quitConfirmation = undefined;
			this.clearEditor();
			this.lastSigintTime = now;
		}
	}

	private handleCtrlD(): void {
		// Only called when editor is empty (enforced by CustomEditor)
		this.runKeyAction(() => this.requestQuit());
	}

	/** A run or a compaction began or ended: a quit warns again, unless it warned of a goal, whose turns come and go. */
	private resetQuit(): void {
		if (!this.input.goalActive()) this.quitConfirmation = undefined;
		this.lastSigintTime = 0;
	}

	private hasQuitConfirmation(now: number): boolean {
		return (
			this.quitConfirmation !== undefined &&
			now - this.quitConfirmation.warnedAt < 3000 &&
			this.quitConfirmation.activity === this.activity()
		);
	}

	/**
	 * What the conversation runs, as the store shows it: its active goal, whose
	 * turns come and go, or its operation, the run or compaction it started and
	 * when, and whether work runs; undefined while nothing runs. A quit
	 * confirmation holds while this stays the same.
	 */
	private activity(): string | undefined {
		const { goal } = this.planning();
		if (goal?.status === "active") return goal.id;
		const phase = this.store.phase;
		const working = this.input.workRunning();
		if (phase?.busy !== true && !working) return undefined;
		return JSON.stringify([
			phase?.operation ?? null,
			phase?.run?.startedAt ?? null,
			phase?.compaction?.startedAt ?? null,
			working,
		]);
	}

	/**
	 * Every interactive quit path must confirm before disposing active work.
	 * Phone attachment does not change local runtime ownership or this
	 * protection. A conversation that keeps running after the TUI quits (a
	 * daemon worker, D6) asks only while a turn runs or a goal is active, also
	 * between the goal's turns: stop it and quit (the default), or leave it
	 * running in the background; running work alone keeps running there.
	 */
	private async requestQuit(): Promise<void> {
		if (this.connector.runsInBackground === true) {
			const goal = this.input.goalActive();
			if (this.connected && (goal || this.store.phase?.operation === "turn")) {
				const what = goal ? "goal" : "turn";
				const stop = `Stop ${what} and quit`;
				const leave = "Leave running in background";
				const choice = await this.showExtensionSelector(goal ? "A goal is active" : "A turn is running", [
					stop,
					leave,
				]);
				if (choice === undefined) return;
				if (choice === stop) await this.stopBeforeQuit(what);
				else this.leftRunning = what;
			}
			await this.shutdown();
			return;
		}
		const now = Date.now();
		const activity = this.activity();
		if (activity !== undefined && !this.hasQuitConfirmation(now)) {
			this.quitConfirmation = { warnedAt: now, activity };
			this.showWarning(
				"Work is active; quitting will interrupt it. Quit again within 3 seconds to confirm. Use /debug to capture diagnostics.",
			);
			return;
		}
		this.quitConfirmation = undefined;
		await this.shutdown();
	}

	/**
	 * Stop the running turn or the active goal before quitting: `abort`, which stops both, then wait (at most a minute)
	 * for the conversation to settle.
	 */
	private async stopBeforeQuit(what: "turn" | "goal"): Promise<void> {
		this.showStatus(`Stopping the ${what}...`);
		try {
			await this.store.client.intent("abort");
		} catch (error) {
			this.showWarning(`Could not stop the ${what}: ${errorText(error)}`);
			return;
		}
		await new Promise<void>((resolve) => {
			const settle = (): void => {
				clearTimeout(timer);
				unsubscribe();
				resolve();
			};
			const timer = setTimeout(settle, STOP_TURN_WAIT_MS);
			const unsubscribe = this.store.subscribe(() => {
				if (this.store.phase?.busy !== true) settle();
			});
			if (this.store.phase?.busy !== true) settle();
		});
	}

	/**
	 * Gracefully shutdown the agent.
	 * Stops the TUI before emitting shutdown events so extension UI cleanup cannot
	 * repaint the final frame while the process is exiting.
	 */
	private isShuttingDown = false;

	/**
	 * Let go of the TUI's conversation through its connector: a daemon
	 * worker's keeps running after the TUI detached; an in-process host's
	 * closes, with the TUI still attached.
	 */
	private disposeRuntimeHost(): Promise<void> {
		// Extension UI is released before the conversation closes or the TUI detaches.
		return this.connector.dispose({ beforeDispose: () => this.leaveConversation("dispose") });
	}

	private flushOutput(stream: NodeJS.WritableStream): Promise<void> {
		return new Promise<void>((resolve) => {
			let settled = false;
			const timeout = setTimeout(settle, OUTPUT_FLUSH_TIMEOUT_MS);
			function settle() {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				stream.off("error", settle);
				resolve();
			}
			stream.once("error", settle);
			try {
				stream.write("", settle);
			} catch {
				settle();
			}
		});
	}

	private async shutdown(options?: { fromSignal?: boolean }): Promise<void> {
		if (this.isShuttingDown) return;
		this.isShuttingDown = true;
		this.connector.stopServing();
		this.leaveWorkViews();
		// Keep signal handlers registered until terminal cleanup has completed.
		// `signal-exit` checks the listener list during the same SIGTERM/SIGHUP
		// dispatch and re-sends the signal if only its own listeners remain.

		await this.closeLspTrace().catch(() => {});
		this.cleanupAllScratchDirectories();

		let info: ConversationInfo | undefined;
		let profile: string | undefined;
		if (!options?.fromSignal) {
			// Interactive quit stops the TUI first so extension cleanup cannot repaint the final frame.
			// Drain in-flight Kitty key releases so they don't leak to the parent shell over slow SSH.
			await this.ui.terminal.drainInput(1000);
			// Read the resume hint's session and profile while the host still serves them. Quit waits for no move.
			if (this.connected && this.movingSince === undefined) {
				info = await this.sessions.info().catch(() => undefined);
			}
			profile = this.catalogs.settings?.profile;

			// The user quit: the terminal has nothing to resume. A signal and a crash leave the record.
			this.programResumeFinal = true;
			this.ui.setProgramResume(undefined);
			this.stop();
		}

		// On SIGTERM/SIGHUP, session_shutdown must run before a dead or stalled terminal can prevent
		// extension cleanup. A restore write that emits EIO triggers emergencyTerminalExit (#4144).
		await this.disposeRuntimeHost();
		let saveFailure: string | undefined;
		try {
			this.settingsManager.rememberActiveProfile();
			await this.settingsManager.flush();
		} catch (error) {
			saveFailure = stripTerminalControls(jsonFileErrorReason(error));
		}

		if (options?.fromSignal) {
			await this.ui.terminal.drainInput(1000);
			this.stop();
		} else {
			const resumeCommand = info === undefined ? undefined : formatResumeCommand(info, profile);
			const write = (text: string) => (this.view ? this.view.terminal.write(text) : process.stdout.write(text));
			if (this.leftRunning) write(`${chalk.dim(`The ${this.leftRunning} keeps running in the background.`)}\n`);
			if (resumeCommand) write(`${chalk.dim("To resume this session:")} ${resumeCommand}\n`);
		}

		if (saveFailure !== undefined) this.writeExitError(`Volt could not save settings: ${saveFailure}\n`);
		const status = saveFailure === undefined ? 0 : 1;
		if (this.view) return this.view.finish(status);
		const streams = saveFailure === undefined ? [process.stdout] : [process.stdout, process.stderr];
		await Promise.all(streams.map((stream) => this.flushOutput(stream)));
		process.exit(status);
	}

	private emergencyTerminalExit(): never {
		this.isShuttingDown = true;
		this.unregisterSignalHandlers();
		killTrackedDetachedChildren();
		// The host closes the language server traces as the process exits.
		this.cleanupAllScratchDirectories();
		// The terminal is gone. Do not run normal shutdown because TUI and
		// extension cleanup can write restore sequences and re-trigger EIO.
		process.exit(129);
	}

	/**
	 * Last-resort handler for uncaught exceptions. The TUI puts stdin into raw
	 * mode and hides the cursor; without this handler, an uncaught throw from
	 * anywhere (e.g. an extension's async `ChildProcess.on("exit")` callback)
	 * tears down the process while leaving the terminal in raw mode with no
	 * cursor, requiring `stty sane && reset` to recover.
	 *
	 * Unlike emergencyTerminalExit, the terminal is still alive here, so we
	 * call ui.stop() to restore cooked mode, the cursor, and disable bracketed
	 * paste / Kitty / modifyOtherKeys sequences.
	 */
	private uncaughtCrash(error: Error): never {
		if (this.isShuttingDown) {
			process.exit(1);
		}
		this.isShuttingDown = true;
		try {
			this.unregisterSignalHandlers();
		} catch {}
		try {
			killTrackedDetachedChildren();
		} catch {}
		try {
			if (this.settingsManager.getProgramStatus()) {
				this.programStatusFinal = true;
				this.ui.setProgramStatus({ state: "error", app: PROGRAM_STATUS_APP });
			}
		} catch {}
		try {
			this.ui.stop();
		} catch {}
		// The host closes the language server traces as the process exits.
		this.cleanupAllScratchDirectories();
		console.error("volt exiting due to uncaughtException:");
		console.error(error);
		process.exit(1);
	}

	/**
	 * Check if shutdown was requested and perform shutdown if so.
	 */
	private async checkShutdownRequested(): Promise<void> {
		if (!this.shutdownRequested) return;
		await this.shutdown();
	}

	private registerSignalHandlers(): void {
		this.unregisterSignalHandlers();

		const signals: NodeJS.Signals[] = ["SIGTERM"];
		if (process.platform !== "win32") {
			signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const handler = () => {
				// SIGHUP no longer hard-exits: graceful shutdown emits session_shutdown
				// first, then attempts terminal restore. A genuinely dead terminal
				// surfaces as an EIO on the restore writes, which the stdout/stderr
				// error handler converts into emergencyTerminalExit (see #4144, #5080).
				killTrackedDetachedChildren();
				void this.shutdown({ fromSignal: true });
			};
			process.prependListener(signal, handler);
			this.signalCleanupHandlers.push(() => process.off(signal, handler));
		}

		const terminalErrorHandler = (error: Error) => {
			if (isDeadTerminalError(error)) {
				this.emergencyTerminalExit();
			}
			throw error;
		};
		process.stdout.on("error", terminalErrorHandler);
		process.stderr.on("error", terminalErrorHandler);
		this.signalCleanupHandlers.push(() => process.stdout.off("error", terminalErrorHandler));
		this.signalCleanupHandlers.push(() => process.stderr.off("error", terminalErrorHandler));

		// Restore the terminal before the process dies on any uncaught throw.
		// Without this, an unhandled exception from extension code (or anywhere
		// in volt) leaves the terminal in raw mode with no cursor.
		const uncaughtExceptionHandler = (error: Error) => {
			this.uncaughtCrash(error);
		};
		process.prependListener("uncaughtException", uncaughtExceptionHandler);
		this.signalCleanupHandlers.push(() => process.off("uncaughtException", uncaughtExceptionHandler));
		// Registering a listener disables Node's default throw, so other reasons
		// still crash exactly like an uncaught exception.
		const unhandledRejectionHandler = (reason: unknown) => {
			this.uncaughtCrash(reason instanceof Error ? reason : new Error(String(reason)));
		};
		process.prependListener("unhandledRejection", unhandledRejectionHandler);
		this.signalCleanupHandlers.push(() => process.off("unhandledRejection", unhandledRejectionHandler));
	}

	private unregisterSignalHandlers(): void {
		for (const cleanup of this.signalCleanupHandlers) {
			cleanup();
		}
		this.signalCleanupHandlers = [];
	}

	private handleCtrlZ(): void {
		if (process.platform === "win32") {
			this.showStatus("Suspend to background is not supported on Windows");
			return;
		}

		if (this.view) {
			const view = this.view;
			this.ui.stop({ preserveScreen: this.ui.mode === "fullscreen" });
			void view.foreground().finally(() => {
				if (view.disconnected.aborted) return;
				this.ui.start();
				this.ui.requestRender(true);
			});
			return;
		}

		// Keep the event loop alive while suspended. Without this, stopping the TUI
		// can leave Node with no ref'ed handles, causing the process to exit on fg
		// before the SIGCONT handler gets a chance to restore the terminal.
		const suspendKeepAlive = setInterval(() => {}, 2 ** 30);

		// Ignore SIGINT while suspended so Ctrl+C in the terminal does not
		// kill the backgrounded process. The handler is removed on resume.
		const ignoreSigint = () => {};
		process.on("SIGINT", ignoreSigint);

		// Set up handler to restore TUI when resumed
		process.once("SIGCONT", () => {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			this.ui.start();
			this.ui.requestRender(true);
		});

		try {
			// Stop the TUI (restore terminal to normal mode without printing a fullscreen transcript).
			this.ui.stop({ preserveScreen: this.ui.mode === "fullscreen" });

			// Send SIGTSTP to process group (pid=0 means all processes in group)
			process.kill(0, "SIGTSTP");
		} catch (error) {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			throw error;
		}
	}

	private async handleFollowUp(): Promise<void> {
		const text = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
		if (!text) return;
		this.fullscreenTranscript.scrollToEnd();
		if (text === "/work") {
			this.editor.setText("");
			this.showWorkInspector();
			return;
		}

		// Alt+Enter queues a follow-up while the conversation runs; while it is idle, it acts like Enter.
		if (!this.connected || (this.store.phase?.operation ?? null) === null) {
			if (this.editor.onSubmit) {
				this.editor.setText("");
				this.editor.onSubmit(text);
			}
			return;
		}
		this.editor.addToHistory?.(text);
		this.editor.setText("");
		await this.sendText(text, { followUp: true });
	}

	/**
	 * Send what the user wrote: an extension command runs at once; other text
	 * goes out with the images it names, as a prompt while the conversation is
	 * idle, else queued as steering (or `followUp`) until the host delivers it.
	 * Text sent before the TUI is connected waits, in order, for its first
	 * conversation; what is sent while the client moves waited already
	 * (`holdForMove`).
	 */
	private async sendText(text: string, options: { followUp: boolean }): Promise<void> {
		await this.clientConnected.promise;
		await this.store.settled();
		const command = this.input.extensionCommand(text);
		if (command !== undefined) {
			await this.input.runCommand(command);
			return;
		}
		const draftImages = this.draftImages.snapshotForText(text);
		let outboundText = text;
		let images: ImageContent[] | undefined;
		if (draftImages.size > 0 || mayAttachImages(text, this.pastedImagePaths)) {
			const model = await this.input.model();
			if (draftImages.size > 0 && !model?.input.includes("image")) {
				outboundText = this.draftImages.expandMarkersToPaths(text, draftImages);
				this.showWarning("Current model does not support image attachments; sent image paths as text.");
			} else {
				images = await this.collectPromptImages(text, model, draftImages);
			}
		}
		const operation = this.store.phase?.operation;
		let delivery: Delivery;
		try {
			delivery = await this.input.send(outboundText, {
				followUp: options.followUp,
				...(images === undefined ? {} : { images }),
			});
		} catch (error) {
			// A message the host lost while sending it holds this one back: say how to release it.
			const stuck = this.input.stuckInput();
			if (stuck === undefined || !errorText(error).includes(stuck.clientMessageId)) throw error;
			throw new Error(`${errorText(error)}. Run /discard-stuck to discard the stuck message.`, { cause: error });
		}
		if (delivery === "operation") {
			this.showStatus(
				operation === "compaction" || operation === "navigation"
					? "Queued message for after compaction"
					: "Queued message for after the current operation",
			);
		}
	}

	/**
	 * Run an async keybinding handler from CustomEditor's synchronous `() => void`
	 * dispatch. Without this the returned promise is dropped, and a rejection
	 * becomes an unhandled rejection that Node raises as an uncaught exception —
	 * tearing the TUI down through uncaughtCrash instead of reporting the error.
	 */
	private runKeyAction(action: () => Promise<void>): void {
		void action().catch((error) => {
			this.showError(error instanceof Error ? error.message : String(error));
		});
	}

	/** Take the queued input back into the editor without stopping the run. */
	private async handleDequeue(): Promise<void> {
		await this.clientConnected.promise;
		const restored = this.putQueuedTextInEditor(await this.input.withdraw());
		if (restored === 0) {
			this.showStatus("No queued messages to restore");
		} else {
			this.showStatus(`Restored ${restored} queued message${restored > 1 ? "s" : ""} to editor`);
		}
	}

	/** The composer's border and label: its mode (shell, Plan, Build), thinking level, goal, and a ready plan's cue. */
	private updateEditorBorderColor(streaming = this.runActive()): void {
		const planning = this.planning();
		const previousToken = this.composerBorder.activeToken;
		const token = this.activeEditorBorderToken();
		this.composerBorder.setMode(token);
		this.editor.borderColor = (text) => this.composerBorder.renderLine(text);
		// A new indicator starts over: a change of the thinking level leaves the sweep as it is.
		if (workingSweepColor(token) !== workingSweepColor(previousToken)) {
			this.loadingAnimation?.setIndicator(this.getWorkingSweep());
		}
		const focused = this.ui.getFocusedComponent();
		this.editor.setTopBorderLabel?.(
			editorTopBorderLabelForState({
				bashMode: this.isBashMode,
				streaming,
				hasText: this.editor.getText().length > 0,
				agentMode: planning.mode,
				planReady: planning.plan?.phase === "ready",
				planChooserFocused: focused !== null && (focused === this.planInspector || focused === this.planDetails),
				planHasNoRoom: this.planHasNoRoom,
				goal: planning.goal,
			}),
		);
		this.ui.requestRender();
	}

	/** Every frame that shows the plan panel calls this, so an unchanged value must not request another. */
	private setPlanHasNoRoom(planHasNoRoom: boolean): void {
		if (this.planHasNoRoom === planHasNoRoom) return;
		this.planHasNoRoom = planHasNoRoom;
		this.updateEditorBorderColor();
	}

	/** Stop what the interrupt key stops now; a stopped run's queued input comes back into the editor. */
	private async interrupt(target: Interruptible): Promise<void> {
		const stopsGoal = this.input.goalActive() && target !== "bash" && target !== "navigation";
		this.putQueuedTextInEditor(await this.input.interrupt(target));
		// Between turns nothing else shows that it stopped.
		if (stopsGoal) this.showStatus("Goal stopped; /goal resumes it");
	}

	private async toggleAgentMode(): Promise<void> {
		await this.clientConnected.promise;
		await this.store.settled();
		const dropsGoal = this.hasGoalToDrop();
		// The transcript marks the switch once the client fold applies it.
		await this.input.toggleAgentMode();
		if (dropsGoal) this.showStatus("Goal dropped");
	}

	/** `/goal <objective>` starts a goal, and `/goal` alone resumes the last one. The transcript shows its host message. */
	private async handleGoalCommand(text: string): Promise<void> {
		const objective = text.slice("/goal".length).trim();
		try {
			await this.clientConnected.promise;
			await this.store.settled();
			await this.store.client.intent("start_goal", objective ? { objective } : {});
		} catch (error: unknown) {
			let message = error instanceof Error ? error.message : String(error);
			const phase =
				objective && /^Finish or discard the (draft|ready|active) plan before starting a goal$/.exec(message)?.[1];
			if (phase) {
				const pane = keyDisplayText("app.plan.togglePane") || "/plan-details";
				if (phase === "active") message += ". Use /plan to return to draft first";
				const change = phase === "ready" ? "Change Plan, then " : "";
				message += `. Open the plan with ${pane} and choose ${change}${DISCARD_DRAFT}, or use /plan-close on a draft.`;
			}
			this.showError(message);
			// An objective can be long: a refused one is not lost, unless the user went on typing.
			if (!this.editor.getText()) this.editor.setText(text);
		}
	}

	private handlePlanningStateChanged(planning: PlanningState): void {
		const previous = this.lastObservedPlan;
		const plan = planning.plan;
		if (
			plan?.phase === "completed" &&
			previous?.id === plan.id &&
			(previous.phase === "active" || previous.phase === "ready")
		) {
			this.showStatus(PLAN_COMPLETE_STATUS);
		}
		this.refreshPlanningUi(planning);
	}

	private refreshPlanningUi(planning = this.planning()): void {
		const current = planning.plan;
		this.lastObservedPlan = current ? { id: current.id, phase: current.phase } : undefined;
		const hideCompletedPlan = current?.phase === "completed" && current.id !== this.revealedCompletedPlanId;
		if (hideCompletedPlan || current?.phase !== "completed") this.revealedCompletedPlanId = undefined;
		const visiblePlanning = hideCompletedPlan ? { ...planning, plan: null } : planning;
		this.planStatus.setPlanning(visiblePlanning);
		this.planInspector.setPlanning(visiblePlanning);
		this.mainView.setPlanning(visiblePlanning);
		const plan = visiblePlanning.plan;
		const split = this.mainView.isTerminalSplit();
		if (split && this.planDetails) {
			this.focusPlanInspector();
			this.closePlanDetails({ focusConversation: false });
		} else if (this.planDetails && plan) {
			this.planDetails.setPlan(plan);
		} else if (this.planDetails) {
			this.closePlanDetails({ focusConversation: !hideCompletedPlan });
		}
		if (!split) this.focusConversation(true);
		this.updateEditorBorderColor();
		if (plan?.phase === "ready") {
			this.presentReadyPlan(plan);
		} else {
			this.readyPlanFocusKey = undefined;
		}
		this.ui.requestRender();
	}

	/**
	 * Offer the ready-plan chooser once per plan revision. Focus moves only between
	 * runs and away from an empty composer, so in-flight typing never reaches it;
	 * otherwise the persistent approval cues stay until the next settlement or refresh.
	 */
	private presentReadyPlan(plan: PlanState): void {
		const readyKey = `${plan.id}:${plan.revision}`;
		if (this.readyPlanFocusKey === readyKey) return;
		if (this.store.phase?.busy || this.editor.getText().length > 0) return;
		if (this.mainView.isTerminalSplit()) {
			if (this.focusPlanInspector()) this.readyPlanFocusKey = readyKey;
		} else if (this.activeView === this.conversationView) {
			if (!this.planDetails) this.showPlanDetails();
			this.readyPlanFocusKey = readyKey;
		}
	}

	/** Return typing from the ready-plan chooser to the composer instead of dropping it. */
	private composeFromPlanChooser(data: string): void {
		if (this.planDetails) this.closePlanDetails();
		else this.focusConversation();
		this.ui.getFocusedComponent()?.handleInput?.(data);
		this.ui.requestRender();
	}

	private showPlanDetails(): void {
		const plan = this.planning().plan;
		if (!plan) {
			this.showStatus("No structured plan yet");
			return;
		}
		if (plan.phase === "completed" && plan.id !== this.revealedCompletedPlanId) {
			this.revealedCompletedPlanId = plan.id;
			this.refreshPlanningUi();
		}
		if (this.mainView.isTerminalSplit()) {
			this.focusPlanInspector();
			return;
		}
		this.showMainTab();
		this.planDetailsContainer.clear();
		this.planDetails = new PlanDetailsComponent({
			plan,
			getTerminalRows: () => this.ui.terminal.rows,
			fullscreenScrollbar: this.settingsManager.getFullscreenScrollbar(),
			onAction: (action) => {
				void this.handlePlanDetailsAction(action);
			},
			onClose: () => this.closePlanDetails(),
			onTextInput: (data) => this.composeFromPlanChooser(data),
			requestRender: () => this.ui.requestRender(),
		});
		this.planDetailsContainer.addChild(this.planDetails);
		// Plan Details shows everything the status strip does.
		this.planStatusContainer.clear();
		this.fullscreenFlexibleSlot.clear();
		this.fullscreenFlexibleSlot.addChild(this.planDetails.getFullscreenLayout(), {
			grow: 1,
			shrink: 1,
			minSize: 0,
		});
		this.planDetails.setFullscreenActive(this.ui.mode === "fullscreen");
		this.fullscreenTranscript.setPrimary(false);
		if (!this.ui.retargetFocus(this.getConversationFocusTarget(), this.planDetails)) {
			this.ui.setFocus(this.planDetails);
		}
		this.updateEditorBorderColor();
	}

	private closePlanDetails(options: { focusConversation?: boolean } = {}): void {
		this.showMainTab();
		const closingDetails = this.planDetails;
		this.planDetailsContainer.clear();
		this.planDetails = undefined;
		this.planStatusContainer.clear();
		this.planStatusContainer.addChild(this.planStatus);
		fillSlot(this.fullscreenFlexibleSlot, this.fullscreenTranscript);
		if (options.focusConversation !== false && this.activeView === this.conversationView) {
			this.focusConversation();
		} else {
			if (closingDetails && this.ui.retargetFocus(closingDetails, this.getConversationFocusTarget())) {
				this.fullscreenTranscript.setPrimary(true);
				this.planPaneReturnFocus = undefined;
			}
			this.updateEditorBorderColor();
		}
	}

	private getConversationFocusTarget(): Component {
		const saved = this.planPaneReturnFocus;
		if (saved && this.editorContainer.children.includes(saved)) return saved;
		return this.editorContainer.children[0] ?? (this.editor as Component);
	}

	private focusPlanInspector(): boolean {
		if (this.activeView !== this.conversationView || !this.mainView.isTerminalSplit()) {
			return false;
		}
		this.showMainTab();
		const focused = this.ui.getFocusedComponent();
		let focusSource: Component | undefined;
		let retargeted = false;
		if (focused !== this.planInspector) {
			if (focused === this.planDetails || (focused !== null && this.editorContainer.children.includes(focused))) {
				focusSource = focused;
			} else {
				const focusSources: Component[] = [...this.editorContainer.children];
				if (this.planDetails) focusSources.unshift(this.planDetails);
				for (const source of focusSources) {
					if (!this.ui.retargetFocus(source, this.planInspector)) continue;
					focusSource = source;
					retargeted = true;
					break;
				}
				if (!retargeted) return false;
			}
		}
		if (!this.planInspector.focused) {
			this.planPaneReturnFocus =
				focusSource && this.editorContainer.children.includes(focusSource)
					? focusSource
					: this.getConversationFocusTarget();
			this.fullscreenTranscript.setPrimary(false);
			this.planInspector.setFullscreenActive(this.ui.mode === "fullscreen");
			this.planInspector.setSelected(true);
			if (!retargeted) this.ui.setFocus(this.planInspector);
		}
		this.updateEditorBorderColor();
		return true;
	}

	private focusConversation(onlyFromPlanInspector = false): boolean {
		const target = this.getConversationFocusTarget();
		const wasInspectorFocused = this.planInspector.focused;
		const retargeted = this.ui.retargetFocus(this.planInspector, target);
		if (!retargeted) {
			if (onlyFromPlanInspector && !wasInspectorFocused) return false;
			this.ui.setFocus(target);
		}
		this.planInspector.setSelected(false);
		this.fullscreenTranscript.setPrimary(true);
		this.planPaneReturnFocus = undefined;
		this.updateEditorBorderColor();
		return true;
	}

	private togglePlanPaneFocus(): void {
		if (this.mainView.isTerminalSplit()) {
			if (this.planInspector.focused) this.focusConversation();
			else this.focusPlanInspector();
			return;
		}
		if (this.planDetails) this.closePlanDetails();
		else if (this.planning().plan) this.showPlanDetails();
	}

	private handlePlanSplitChange(split: boolean): void {
		if (this.renderer instanceof TuiMainScreen) this.renderer.resetViewportOnNextRender();
		this.planInspector.setFullscreenActive(split && this.ui.mode === "fullscreen");
		if (split) {
			const hadPlanDetails = this.planDetails !== undefined;
			const plan = this.planning().plan;
			if (hadPlanDetails) {
				this.focusPlanInspector();
				this.closePlanDetails({ focusConversation: false });
			} else if (plan?.phase === "ready") {
				// A plan that just became ready opens the split mid-run; offer it under the same rules as settlement.
				this.presentReadyPlan(plan);
			}
			return;
		}
		this.fullscreenTranscript.setPrimary(true);
		this.focusConversation(true);
		if (this.planHasNoRoom) this.setPlanHasNoRoom(false);
		if (this.planning().plan?.phase === "ready" && !this.planDetails && this.activeView === this.conversationView) {
			this.showPlanDetails();
		}
	}

	private async discardDraft(plan: PlanState): Promise<void> {
		// Let the selector restore the editor, not the plan view, even on cancellation or rejection.
		this.closePlanDetails();
		const { conversation, state, client } = this.store;
		const { sessionGeneration } = client;
		const expectedOrdinal = state.ordinal;
		const { id: planId, revision: expectedRevision } = plan;
		const running = () => this.runActive() || this.store.phase?.operation === "turn";
		const wait = "Wait for the current run to finish before discarding the draft";
		if (running()) return this.showWarning(wait);
		if (!conversation || sessionGeneration === undefined) {
			return this.showWarning("No conversation to discard the draft from");
		}
		const choice = await this.showExtensionSelector(
			`Discard draft "${plan.title?.trim() || "Untitled plan"}" (revision ${expectedRevision})?`,
			["Keep draft", DISCARD_DRAFT],
		);
		if (choice !== DISCARD_DRAFT) return;
		try {
			// A reconnect sends queued intents before the snapshot that can reveal a different log.
			await client.caughtUp();
			if (running()) return this.showWarning(wait);
			const current = this.planning().plan;
			if (
				client.disconnected ||
				client.sessionGeneration !== sessionGeneration ||
				this.store.conversation !== conversation ||
				current?.phase !== "draft" ||
				current.id !== planId ||
				current.revision !== expectedRevision
			) {
				this.showWarning("The conversation or draft changed; reopen the plan before discarding");
				return;
			}
			// Only the host can distinguish a branch move from unrelated entries since the question opened.
			await client.intent("plan_discard", { planId, expectedRevision }, { conversation, expectedOrdinal });
			this.showStatus("Draft discarded");
		} catch (error: unknown) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async closePlan(): Promise<void> {
		const plan = this.planning().plan;
		if (!plan) {
			this.showStatus("No plan to close");
			return;
		}
		if (plan.phase === "draft") return this.discardDraft(plan);
		if (this.runActive()) {
			this.showWarning("Wait for the current run to finish before closing the plan");
			return;
		}
		switch (plan.phase) {
			case "ready":
				this.showWarning(
					`This plan is ready; choose Execute Plan or Change Plan in the plan pane (${keyText("app.plan.togglePane")})`,
				);
				return;
			case "active":
				this.showWarning(
					`This plan is still executing; ${keyText("app.mode.toggle")} returns it to draft for replanning`,
				);
				return;
		}
		try {
			this.closePlanDetails();
			await this.store.client.intent("plan_discard", { planId: plan.id, expectedRevision: plan.revision });
			this.showStatus("Plan closed");
		} catch (error: unknown) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async handlePlanDetailsAction(action: PlanDetailsAction): Promise<void> {
		if (this.planActionPending) return;
		this.planActionPending = true;
		this.planInspector?.setPendingAction(action);
		this.planDetails?.setPendingAction(action);
		try {
			if (action === "close" || action === "discard") {
				await this.closePlan();
				return;
			}
			const plan = this.planning().plan;
			if (!plan || plan.phase !== "ready") {
				this.showWarning("The ready plan changed; reopen Plan Details");
				this.closePlanDetails();
				return;
			}
			try {
				const revision = { planId: plan.id, expectedRevision: plan.revision };
				if (action === "change") {
					await this.store.client.intent("plan_change", revision);
					this.closePlanDetails();
					this.showStatus("Describe the changes you want in the normal composer");
					return;
				}
				this.closePlanDetails();
				const accepted = await this.store.client.intent("plan_execute", { ...revision, strategy: action });
				// A plan executed in a new session moves the TUI there: the status shows in it, unless the user went back.
				if (accepted.conversation !== undefined && !(await this.store.showing(accepted.conversation))) return;
				const approved = this.planning().plan;
				if (
					approved?.id !== plan.id ||
					approved.execution?.approvedRevision !== plan.revision ||
					approved.execution.strategy !== action ||
					approved.execution.targetSessionId !== this.store.conversation
				)
					return;
				// In place, the live transition announces completion. A new session opens on the completed snapshot.
				if (approved.phase === "completed" && accepted.conversation !== undefined)
					this.showStatus(PLAN_COMPLETE_STATUS);
				if (approved.phase !== "active") return;
				this.showStatus(
					accepted.conversation !== undefined
						? `Executing plan in session ${accepted.conversation}`
						: accepted.result?.started
							? "Plan execution started"
							: "Plan execution was already started",
				);
			} catch (error: unknown) {
				this.showError(error instanceof Error ? error.message : String(error));
				// Offer the chooser again if the plan is still waiting on a decision.
				this.readyPlanFocusKey = undefined;
				this.refreshPlanningUi();
			}
		} finally {
			this.planActionPending = false;
			this.planInspector?.setPendingAction(undefined);
			this.planDetails?.setPendingAction(undefined);
		}
	}

	private async cycleThinkingLevel(): Promise<void> {
		await this.clientConnected.promise;
		const newLevel = await this.input.cycleThinkingLevel();
		if (newLevel === undefined) {
			this.showStatus("Current model does not support thinking");
		} else {
			this.updateEditorBorderColor();
			this.showStatus(`Thinking level: ${newLevel}`);
		}
	}

	private activeModelThinkingLevels(): readonly ClientState["thinkingLevel"][] {
		const ref = this.store.state.model;
		if (ref === null) return [];
		const model = this.catalogs.models?.models.find((m) => m.provider === ref.provider && m.id === ref.modelId);
		return model?.reasoning ? model.availableThinkingLevels : [];
	}

	private closeThinkingPicker(): void {
		this.thinkingOverlay?.hide();
		this.thinkingOverlay = undefined;
	}

	private toggleThinkingPicker(): void {
		if (this.thinkingOverlay) {
			this.closeThinkingPicker();
			return;
		}
		if (this.isShuttingDown || this.sessionRenderSuspension || this.store.moving !== undefined) return;
		const levels = this.activeModelThinkingLevels();
		if (this.ui.mode !== "fullscreen" || levels.length <= 1) {
			this.runKeyAction(() => this.cycleThinkingLevel());
			return;
		}
		this.closeSubagentPicker();
		const close = () => this.closeThinkingPicker();
		const picker = new ThinkingLevelPicker(
			{
				levels: () => this.activeModelThinkingLevels(),
				current: () => this.store.state.thinkingLevel,
				requestRender: () => this.ui.requestRender(),
				onCancel: close,
				onSelect: (level) => {
					close();
					this.runKeyAction(() => this.selectThinkingLevel(level));
				},
			},
			this.store.state.thinkingLevel,
		);
		this.thinkingOverlay = this.ui.showOverlay(picker, {
			width: 24,
			maxHeight: 10,
			popup: {
				anchor: () =>
					this.thinkingOverlay?.isFocused() && this.activeView === this.conversationView
						? this.footerContainer
						: undefined,
				onHeight: (rows) => picker.setHeight(rows),
				onWheel: (direction) => picker.scroll(direction),
				onDismiss: close,
			},
		});
	}

	private async selectThinkingLevel(level: ClientState["thinkingLevel"]): Promise<void> {
		await this.clientConnected.promise;
		const conversation = this.store.conversation;
		const stale = Symbol("stale-thinking-pick");
		let effective: ClientState["thinkingLevel"];
		try {
			effective = await this.input.selectThinkingLevel(level, async (write) => {
				if (this.store.conversation !== conversation) throw stale;
				return write();
			});
		} catch (error) {
			if (error === stale) return;
			throw error;
		}
		if (this.store.conversation !== conversation) return;
		this.updateEditorBorderColor();
		this.showStatus(`Thinking level: ${effective}`);
	}

	private async cycleModel(direction: "forward" | "backward"): Promise<void> {
		await this.clientConnected.promise;
		const cycle = await this.input.cycleModel(direction);
		if (cycle.kind === "single") {
			this.showStatus(cycle.scoped ? "Only one model in scope" : "Only one model available");
			return;
		}
		this.updateEditorBorderColor();
		const thinkingStr =
			cycle.model.reasoning && cycle.thinkingLevel !== "off" ? ` (thinking: ${cycle.thinkingLevel})` : "";
		this.showStatus(`Switched to ${cycle.model.name || cycle.model.id}${thinkingStr}`);
	}

	private toggleToolOutputExpansion(): void {
		this.setToolsExpanded(!this.toolOutputExpanded);
	}

	/**
	 * Regular mode applies a tool output or thinking toggle to the live rows and the rows committed after it; the
	 * rows already in scrollback stay as written, so the transcript viewer opens to show them with the toggle applied.
	 */
	private showToggleInViewer(): void {
		if (this.renderer.mode !== "regular" || this.activeView !== this.conversationView) return;
		if (!this.chatContainer.hasScrollback) return;
		this.openTranscriptViewer();
	}

	private setToolsExpanded(expanded: boolean): void {
		this.toolOutputExpanded = expanded;
		if (isExpandable(this.builtInHeader)) {
			this.builtInHeader.setExpanded(expanded);
		}
		for (const child of this.chatContainer.children) {
			if (isExpandable(child)) {
				child.setExpanded(expanded);
			}
		}
		this.chatContainer.recutCommitPoint();
		this.chatContainer.markAllDirty();
		this.ui.requestRender();
	}

	private toggleThinkingBlockVisibility(): void {
		this.hideThinkingBlock = !this.hideThinkingBlock;
		this.settingsManager.setHideThinkingBlock(this.hideThinkingBlock);
		this.transcript.applyDisplaySettings();
		this.showStatus(`Thinking blocks: ${this.hideThinkingBlock ? "hidden" : "visible"}`);
	}

	/** Expand the finished turns fullscreen collapses, or collapse them again. */
	private toggleFinishedTurns(): void {
		if (!this.settingsManager.getCollapseFinishedTurns()) {
			this.showStatus("Finished turns are not collapsed: turn on Collapse finished turns in /settings");
			return;
		}
		this.finishedTurnsExpanded = !this.finishedTurnsExpanded;
		this.transcript.refold();
		this.showStatus(`Finished turns: ${this.finishedTurnsExpanded ? "expanded" : "collapsed"}`);
	}

	private async openExternalEditor(): Promise<void> {
		const editorCommand = externalEditorCommand();
		if (!editorCommand) {
			this.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		const currentText = this.editor.getExpandedText?.() ?? this.editor.getText();
		// The draft directory is tracked so shutdown removes it if the editor is still open.
		const edited = await editInExternalEditor(this.ui, editorCommand, currentText, {
			create: () => this.createScratchDirectory("volt-editor-"),
			remove: (directoryPath) => this.removeScratchDirectory(directoryPath),
		});
		// When the editor did not exit cleanly, the original text stays.
		if (edited !== undefined) this.editor.setText(edited);
	}

	// =========================================================================
	// UI helpers
	// =========================================================================

	clearEditor(): void {
		this.editor.setText("");
		this.ui.requestRender();
	}

	showError(errorMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("error", `Error: ${errorMessage}`), 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.ui.requestRender();
	}

	showWarning(warningMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("warning", `Warning: ${warningMessage}`), 1, 0));
		this.ui.requestRender();
	}

	showNewVersionNotification(release: LatestVoltRelease): void {
		const action = theme.fg("accent", `${APP_NAME} update`);
		const updateInstruction = theme.fg("muted", `New version ${release.version} is available. Run `) + action;
		const note = release.note?.trim();

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.chatContainer.addChild(
			new Text(`${theme.bold(theme.fg("warning", "Update Available"))}\n${updateInstruction}`, 1, 0),
		);
		if (note) {
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(
				new Markdown(note, 1, 0, this.getMarkdownThemeWithSettings(), {
					color: (text) => theme.fg("muted", text),
				}),
			);
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.ui.requestRender();
	}

	showPackageUpdateNotification(packages: string[]): void {
		const action = theme.fg("accent", `${APP_NAME} update`);
		const updateInstruction = theme.fg("muted", "Package updates are available. Run ") + action;
		const packageLines = packages.map((pkg) => `- ${pkg}`).join("\n");

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.chatContainer.addChild(
			new Text(
				`${theme.bold(theme.fg("warning", "Package Updates Available"))}\n${updateInstruction}\n${theme.fg("muted", "Packages:")}\n${packageLines}`,
				1,
				0,
			),
		);
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.ui.requestRender();
	}

	/**
	 * Show the input queued for the next turn, as the client fold holds it:
	 * the notices of finished work, then the user's steering and follow-up text.
	 */
	private updatePendingMessagesDisplay(): void {
		this.queueContainer.clear();
		this.shownQueue = this.store.state.queue;
		const { steering, followUp, notices } = this.input.queue();
		// Notices of finished work wait for the next turn too; they leave with it.
		if (notices.length > 0) {
			this.queueContainer.addChild(new Spacer(1));
			for (const notice of notices) {
				this.queueContainer.addChild(new TruncatedText(queuedWorkNoticeLine(notice), 1, 0));
			}
		}
		if (steering.length > 0 || followUp.length > 0) {
			this.queueContainer.addChild(new Spacer(1));
			for (const message of steering) {
				const text = theme.fg("dim", `Steering: ${message}`);
				this.queueContainer.addChild(new TruncatedText(text, 1, 0));
			}
			for (const message of followUp) {
				const text = theme.fg("dim", `Follow-up: ${message}`);
				this.queueContainer.addChild(new TruncatedText(text, 1, 0));
			}
			const dequeueHint = this.mainKeyHint(
				`↳ ${this.getAppKeyDisplay("app.message.dequeue")} to edit all queued messages`,
			);
			if (dequeueHint) this.queueContainer.addChild(new TruncatedText(theme.fg("dim", dequeueHint), 1, 0));
		}
	}

	/** Show the queued input again when the client fold's queue changed. */
	private showQueueIfChanged(): void {
		if (this.store.state.queue === this.shownQueue) return;
		this.updatePendingMessagesDisplay();
		this.ui.requestRender();
	}

	/** Put withdrawn queued text before the editor's draft; the count of inputs it put back. */
	private putQueuedTextInEditor(withdrawn: readonly WithdrawnInput[]): number {
		if (withdrawn.length > 0) this.putTextInEditor(withdrawn.map((input) => input.text));
		this.runKeyAction(() => this.warnOfMissingImages(withdrawn));
		return withdrawn.length;
	}

	/**
	 * Say how many images of the withdrawn input its returned text no longer leads to, for example because another client
	 * queued them, or a terminal closed since.
	 */
	private async warnOfMissingImages(withdrawn: readonly WithdrawnInput[]): Promise<void> {
		let missing = 0;
		for (const { text, images } of withdrawn) {
			if (images === undefined) continue;
			// Whether a file is there does not depend on the model selected now. The same text and files give the same data.
			const found = await collectPromptImageAttachments(
				text,
				this.input.catalog.cwd ?? process.cwd(),
				{ input: ["image"] },
				this.pastedImagePaths,
				this.draftImages.snapshotForText(text),
			);
			missing += images.filter((image) => !found?.images.some(({ data }) => data === image.data)).length;
		}
		if (missing === 0) return;
		this.showWarning(`${missing} image${missing > 1 ? "s" : ""} could not be restored.`);
	}

	/** Put `texts` before the editor's draft. */
	private putTextInEditor(texts: readonly string[]): void {
		this.editor.setText([...texts, this.editor.getText()].filter((text) => text.trim()).join("\n\n"));
		this.ui.requestRender();
	}

	// =========================================================================
	// Renderer-aware view composition
	// =========================================================================

	private createDedicatedView(component: Component): ActiveViewDescriptor {
		return {
			regularComponents: [component],
			fullscreenRoot: new VStack([{ component, grow: 1, shrink: 1, minSize: 0 }]),
		};
	}

	/**
	 * The view of a question. In fullscreen mode one taller than the terminal shows its answers first and scrolls,
	 * and any key it receives brings the answers back. In regular mode its start is in the terminal's scrollback.
	 */
	private createQuestionView(question: ExtensionSelectorComponent | HostDialogComponent): ActiveViewDescriptor {
		const fullscreenRoot = new QuestionView(
			question instanceof ExtensionSelectorComponent ? new FittedDialog(question, this.ui) : question,
		);
		question.onInput = () => fullscreenRoot.showAnswers();
		return { regularComponents: [question], fullscreenRoot };
	}

	private stopInteractiveTui(fullscreenExitOutput: "transcript" | "resume-hint"): void {
		this.dismissImageLightbox?.();
		if (this.renderer.mode === "fullscreen" && fullscreenExitOutput === "transcript") {
			// The transcript's rows, not the view that shows, go to the main screen one at a time.
			while (this.renderer.hasOverlayEntries) this.renderer.hideOverlay();
			const suspension = this.sessionRenderSuspension;
			this.sessionRenderSuspension = undefined;
			suspension?.release();
			this.ui.stop({ exitTranscript: (width) => this.chatContainer.frames(width) });
			return;
		}
		if (this.activeView === this.loadingView && this.renderer instanceof TuiMainScreen) {
			// The main screen keeps its last frame: the conversation, not the loading screen that filled it.
			this.activateView(this.conversationView, null, false);
			this.renderer.resetViewportOnNextRender();
			this.renderer.renderNow();
		}
		this.ui.stop({ preserveScreen: this.renderer.mode === "fullscreen" });
	}

	/**
	 * Open the transcript on the alternate screen from regular mode, with the current tool output expansion and
	 * thinking block visibility, and fullscreen's scrolling, search, selection, and copy. Closing it returns to
	 * regular mode; the terminal restores the main screen, so its scrollback stays untouched.
	 */
	private openTranscriptViewer(): void {
		if (this.transcriptViewer) return;
		if (this.renderer.mode === "fullscreen") {
			this.showStatus("The transcript already scrolls in fullscreen mode");
			return;
		}
		if (this.renderer.hasOverlayEntries) return;
		const bar = new TranscriptViewerBar(this.keybindings, {
			close: () => this.closeTranscriptViewer(),
			openSearch: () => {
				if (this.renderer instanceof TuiAltScreen) this.renderer.openSearch();
			},
			toggleToolOutput: () => this.toggleToolOutputExpansion(),
			toggleThinking: () => this.toggleThinkingBlockVisibility(),
			toggleTurns: () => this.toggleFinishedTurns(),
		});
		const view: ActiveViewDescriptor = {
			regularComponents: [bar],
			fullscreenRoot: new VStack([
				{ component: this.fullscreenTranscript, basis: 0, grow: 1, shrink: 1, minSize: 0 },
				{ component: bar, shrink: 0, minSize: 1 },
			]),
		};
		const returnView = this.activeView;
		this.transcriptViewer = { returnView, returnFocus: this.ui.getFocusedComponent() };
		this.activeView = view;
		this.fullscreenTranscript.scrollToEnd();
		if (!this.switchTuiMode("fullscreen")) {
			this.activeView = returnView;
			this.transcriptViewer = undefined;
			return;
		}
		this.fullscreenTranscript.setPrimary(true);
		this.ui.setFocus(bar);
	}

	private closeTranscriptViewer(startRenderer = true): void {
		const viewer = this.transcriptViewer;
		if (!viewer) return;
		this.transcriptViewer = undefined;
		// The viewer's search shows as an overlay, which would keep the renderer from switching.
		while (this.renderer.hasOverlayEntries) this.renderer.hideOverlay();
		this.activeView = viewer.returnView;
		this.fullscreenTranscript.scrollToEnd();
		this.switchTuiMode("regular", startRenderer);
		this.ui.setFocus(viewer.returnFocus);
	}

	private switchTuiMode(mode: TuiMode, startRenderer = true): boolean {
		const previousUi = this.renderer;
		if (mode === previousUi.mode) return true;
		this.closeSubagentPicker();
		this.closeThinkingPicker();
		if (previousUi.hasOverlayEntries) return false;

		const focus = previousUi.getFocusedComponent();
		const terminal = previousUi.terminal;
		const showHardwareCursor = previousUi.getShowHardwareCursor();
		const clearOnShrink = previousUi.getClearOnShrink();
		if (previousUi instanceof TuiMainScreen) {
			this.mainScreenRenderState = previousUi.captureRenderState();
		}

		const previousSuspension = this.sessionRenderSuspension;
		previousUi.stop({ preserveScreen: true });
		previousUi.setFocus(null);
		previousUi.clear();
		if (isViewportTUI(previousUi)) previousUi.setLayoutRoot(undefined);

		const nextUi = createInteractiveTui({
			tuiMode: mode,
			showHardwareCursor,
			logDirectory: getAgentDir(),
			terminal,
			onRightClickPaste: this.onRightClickPaste,
		});
		nextUi.setClearOnShrink(clearOnShrink);
		if (nextUi instanceof TuiMainScreen) {
			nextUi.setScrollback(this.mainView);
			if (this.mainScreenRenderState) nextUi.restoreRenderState(this.mainScreenRenderState);
		}
		const nextSuspension = previousSuspension ? nextUi.suspendRendering() : undefined;

		this.renderer = nextUi;
		this.options.tuiMode = mode;
		this.activateView(this.activeView, focus, false);
		nextUi.invalidate();
		// The new renderer reports the status, the resume command, and the progress state from its start on, the status
		// also after its own prompt marks.
		nextUi.setProgramStatus(this.reportedProgramStatus);
		nextUi.setProgramResume(this.reportedProgramResume);
		nextUi.setWorkingDirectory(this.reportedWorkingDirectory);
		nextUi.setTerminalProgress(this.reportedTerminalProgress);
		if (startRenderer) nextUi.start();
		this.setupGlobalInputRouting();
		this.setupPlanPaneInputRouting();

		if (previousSuspension) {
			this.sessionRenderSuspension = nextSuspension;
			previousSuspension.release();
		}
		return true;
	}

	private activateView(view: ActiveViewDescriptor, focus: Component | null, forceRender = true): void {
		const settings = this.settingsView;
		if (settings?.retired && view.regularComponents.includes(settings.selector)) {
			settings.dismiss();
			return;
		}
		// A dialog that opened over the loading screen returns to the conversation once the load ended, and one that opened
		// before a move took long returns to the screen that covers the move.
		if (view === this.loadingView && this.loading === undefined) view = this.conversationView;
		else if (view === this.conversationView && this.movingSince !== undefined && this.coversMove()) {
			view = this.loadingView;
		}
		// A dedicated view must never receive input behind the work overlay, and none returns to a work tab.
		if (
			focus === this.workInspector ||
			focus === this.workTabBar ||
			focus instanceof SubagentPicker ||
			focus instanceof ThinkingLevelPicker
		)
			focus = this.editor;
		// A work inspector over retiring settings keeps the keyboard; only its return target changes.
		const covered =
			(this.workOverlay || this.subagentOverlay) &&
			view === this.conversationView &&
			this.activeView.regularComponents.some(
				(component) => component instanceof SettingsSelectorComponent && this.ui.retargetFocus(component, focus),
			);
		if (!covered) this.leaveWorkViews();
		// The main screen writes the conversation's finished rows to scrollback, whichever view shows.
		if (this.renderer instanceof TuiMainScreen) this.renderer.setScrollback(this.mainView);
		this.ui.clear();
		for (const component of view.regularComponents) this.ui.addChild(component);
		if (isViewportTUI(this.ui)) this.ui.setLayoutRoot(view.fullscreenRoot);
		this.activeView = view;
		const split = view === this.conversationView && this.mainView?.isTerminalSplit() === true;
		this.planInspector?.setFullscreenActive(split && this.ui.mode === "fullscreen");
		this.planDetails?.setFullscreenActive(view === this.conversationView && !split && this.ui.mode === "fullscreen");
		if (view === this.conversationView && this.fullscreenTranscript) {
			this.fullscreenTranscript.setPrimary(focus !== this.planInspector && this.planDetails === undefined);
		}
		if (!covered) this.ui.setFocus(focus);
		if (this.builtInHeader instanceof StartupHeaderComponent) {
			if (view === this.conversationView) {
				this.builtInHeader.startAnimation();
			} else {
				this.builtInHeader.stopAnimation();
			}
		}
		this.ui.requestRender(forceRender);
	}

	/** Whether the Braille startup header is eligible to stay live and animate on an empty session. */
	private canAnimateStartupHeader(): boolean {
		return (
			this.builtInHeader instanceof StartupHeaderComponent &&
			!this.builtInHeader.isReducedMotion &&
			!this.toolOutputExpanded &&
			this.store.transcript().length === 0 &&
			!this.chatContainer.hasScrollback
		);
	}

	// =========================================================================
	// Selectors
	// =========================================================================

	/**
	 * Shows a selector as a temporary viewport so transcript and startup content
	 * cannot consume the rows needed for its title, controls, and close action.
	 * @param create Factory that receives a `done` callback and returns the component and focus target
	 */
	private showSelector(create: SelectorFactory): void {
		this.leaveWorkViews();
		const previousView = this.activeView;
		const previousFocus = this.ui.getFocusedComponent();
		let component: Component | undefined;
		let dispose: (() => void) | undefined;
		let closed = false;
		const done = () => {
			if (closed) return;
			closed = true;
			dispose?.();
			if (!component) return;
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.activateView(previousView, previousFocus ?? this.editor);
		};
		const created = create(done);
		component = created.component;
		dispose = created.dispose;
		if (closed) {
			dispose?.();
			return;
		}
		this.activateView(this.createDedicatedView(component), created.focus);
	}

	/** Return to the conversation from what shows its work: the inspector closes, and `Main` shows. */
	private leaveWorkViews(): void {
		this.closeSubagentPicker();
		this.closeThinkingPicker();
		this.dismissWorkInspector?.();
		this.dismissImageLightbox?.();
		this.showMainTab();
	}

	/** Whether the draft image attachment strip can show: only while the normal editor is mounted. */
	private offersImageAttachments(): boolean {
		return this.editorContainer.children[0] === this.editor;
	}

	/** The work of the pill `workId` as it shows it. */
	private workPill(workId: string): WorkItemView | undefined {
		return this.workTabStrip.works().find((view) => view.item.workId === workId);
	}

	/** Whether the strip can show: not while a dialog has the editor's place. */
	private offersWorkTabs(): boolean {
		const shown = this.editorContainer.children[0];
		return shown === this.editor || shown === this.workTabBar;
	}

	private closeSubagentPicker(): void {
		this.subagentOverlay?.hide();
		this.subagentOverlay = undefined;
	}

	private toggleSubagentPicker(): void {
		if (this.subagentOverlay) {
			this.closeSubagentPicker();
			return;
		}
		if (this.isShuttingDown || this.sessionRenderSuspension || this.store.moving !== undefined) return;
		this.closeThinkingPicker();
		const close = () => this.closeSubagentPicker();
		const picker = new SubagentPicker(
			{
				agents: () => this.workTabStrip.agents(),
				requestRender: () => this.ui.requestRender(),
				onCancel: close,
				onSelect: (id) => {
					close();
					this.selectWorkTab(id);
				},
			},
			this.workTab?.workId,
		);
		this.subagentOverlay = this.ui.showOverlay(picker, {
			width: 52,
			maxHeight: 10,
			popup: {
				anchor: () =>
					this.subagentOverlay?.isFocused() && this.offersWorkTabs() ? this.workTabStrip.count.anchor : undefined,
				onHeight: (rows) => picker.setHeight(rows),
				onWheel: (direction) => picker.scroll(direction),
				onDismiss: close,
			},
		});
	}

	/** The tab `app.work.tab.next` goes to; undefined where it switches none, and the key opens the inspector. */
	private nextWorkTab(): string | undefined {
		if (this.ui.mode !== "fullscreen" || this.activeView !== this.conversationView) return undefined;
		if (this.ui.hasOverlay() || !this.offersWorkTabs()) return undefined;
		const works = this.workTabStrip.works();
		if (works.length === 0) return undefined;
		const tabs = [MAIN_WORK_TAB, ...works.map((view) => view.item.workId)];
		return tabs[(tabs.indexOf(this.workTab?.workId ?? MAIN_WORK_TAB) + 1) % tabs.length];
	}

	/** Show a tab in place of the one that shows; only from and to `Main` do the editor and the focus change. */
	private selectWorkTab(tabId: string): void {
		if (tabId === MAIN_WORK_TAB) {
			this.showMainTab();
			return;
		}
		const shown = this.workTab;
		if (shown?.workId === tabId) return;
		if (shown === undefined) {
			if (this.planDetails) this.closePlanDetails();
			else if (this.planInspector.focused) this.focusConversation();
		}
		let view = this.workTabViews.get(tabId);
		if (view === undefined) {
			view = new WorkTabView({
				source: this.work,
				workId: tabId,
				pill: () => this.workPill(tabId),
				scrollbar: this.settingsManager.getFullscreenScrollbar(),
				requestRender: () => this.ui.requestRender(),
			});
			this.workTabViews.set(tabId, view);
		}
		shown?.hide();
		this.workTab = view;
		this.workTabBar.reset();
		fillSlot(this.fullscreenFlexibleSlot, view);
		view.show();
		this.pruneWorkTabs();
		this.ui.requestRender();
		if (shown !== undefined) return;
		this.editorContainer.clear();
		this.editorContainer.addChild(this.workTabBar);
		this.refreshDockHints();
		this.ui.setFocus(this.workTabBar);
	}

	/** Show the transcript and the editor again in place of a work tab. */
	private showMainTab(): void {
		const shown = this.workTab;
		if (shown === undefined) return;
		shown.hide();
		this.workTab = undefined;
		this.workTabBar.reset();
		fillSlot(this.fullscreenFlexibleSlot, this.fullscreenTranscript);
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor as Component);
		this.refreshDockHints();
		// An overlay above keeps the focus, and returns it to the editor instead of the bar.
		this.ui.retargetFocus(this.workTabBar, this.editor as Component);
		this.pruneWorkTabs();
		this.ui.requestRender();
	}

	/** The id of what a cancel in the shown tab cancels; undefined when it is being cancelled or cannot be. */
	private workTabCancelId(): string | undefined {
		const target = this.workTab && workToCancel(this.work.items(), this.workTab.workId);
		return target?.actions.cancel && workStateLabel(target) !== "cancelling" ? target.item.workId : undefined;
	}

	private cancelWorkInTab(workId: string): void {
		void this.work.cancel(workId).catch((error: unknown) => {
			const reason =
				error instanceof Error && error.message ? error.message : "This work can no longer be cancelled";
			// The transcript, which shows errors otherwise, is not in view.
			if (this.renderer instanceof TuiAltScreen) this.renderer.flash(reason, 3000);
		});
	}

	/**
	 * A wrapper job's tab follows its first open subagent. A selected tab stays visible after its work ends
	 * until the user leaves it or the client no longer holds the work.
	 */
	private syncWorkTabs(): void {
		// Between two snapshots the client holds nothing.
		if (this.store.state === emptyClientState()) return;
		if (this.subagentOverlay && this.workTabStrip.agents().length === 0) this.closeSubagentPicker();
		if (this.workTabViews.size === 0) return;
		const shown = this.workTab?.workId;
		if (shown !== undefined) {
			const group = semanticWorkGroups(this.work.items()).find(({ job }) => job?.item.workId === shown);
			const openMember = group?.members.find(({ item }) => item.outcome === undefined);
			if (openMember) this.selectWorkTab(openMember.item.workId);
			else if (this.work.item(shown) === undefined) this.showMainTab();
		}
		this.pruneWorkTabs();
	}

	/** Forget unselected tabs whose pill is gone. */
	private pruneWorkTabs(): void {
		const pills = new Set(this.workTabStrip.works().map((view) => view.item.workId));
		for (const [workId, view] of this.workTabViews) {
			if (view === this.workTab || pills.has(workId)) continue;
			view.dispose();
			this.workTabViews.delete(workId);
		}
	}

	/** Show `Main` and forget every visited tab: another log shows, or the TUI stops. */
	private closeWorkTabs(): void {
		this.closeSubagentPicker();
		this.showMainTab();
		for (const view of this.workTabViews.values()) view.dispose();
		this.workTabViews.clear();
	}

	/** Show the work inspector over the conversation, or focus it when it shows; `workId` selects an item. */
	private showWorkInspector(workId?: string): void {
		this.closeSubagentPicker();
		this.closeThinkingPicker();
		// Not over a conversation the TUI is leaving: rendering waits, or the loading screen shows.
		if (this.isShuttingDown || this.sessionRenderSuspension || this.store.moving !== undefined) return;
		if (this.workOverlay) {
			this.workOverlay.focus();
			if (workId === undefined) this.workInspector?.refresh();
			else this.workInspector?.show(workId);
			return;
		}
		let closed = false;
		let overlay: OverlayHandle | undefined;
		const inspector = new WorkInspector(this.work, {
			getHeight: () => Math.max(1, this.ui.terminal.rows - 2),
			requestRender: () => this.ui.requestRender(),
			onClose: () => close(),
			...(workId === undefined ? {} : { workId }),
		});
		const close = () => {
			if (closed) return;
			closed = true;
			inspector.dispose();
			// Remove only this overlay; another dialog can be stacked above it.
			overlay?.hide();
			if (this.workInspector === inspector) {
				this.workInspector = undefined;
				this.workOverlay = undefined;
				this.dismissWorkInspector = undefined;
			}
			this.ui.requestRender();
		};
		try {
			overlay = this.ui.showOverlay(inspector, {
				width: "100%",
				maxHeight: "100%",
				margin: { top: 1, bottom: 1, left: 0, right: 0 },
			});
		} catch (error) {
			inspector.dispose();
			throw error;
		}
		this.workInspector = inspector;
		this.workOverlay = overlay;
		this.dismissWorkInspector = close;
	}

	/** Open the high-quality image lightbox over the conversation, or focus it when open. */
	private showImageLightbox(initialDraftIndex?: number): void {
		if (this.isShuttingDown || this.sessionRenderSuspension || this.store.moving !== undefined) return;
		if (this.imageLightboxOverlay) {
			this.imageLightboxOverlay.focus();
			return;
		}
		const draftAttachments = this.draftImages.activeInText(this.editor.getText());
		const items = collectLightboxImages(this.store.transcript(), draftAttachments);
		if (items.length === 0) {
			this.showStatus("No images in this conversation or draft to inspect");
			return;
		}
		const draftOffset = Math.max(0, items.length - draftAttachments.length);
		const initialIndex =
			initialDraftIndex !== undefined && initialDraftIndex >= 0 && initialDraftIndex < draftAttachments.length
				? draftOffset + initialDraftIndex
				: undefined;
		let closed = false;
		let overlay: OverlayHandle | undefined;
		const lightbox = new ImageLightbox({
			items,
			...(initialIndex === undefined ? {} : { initialIndex }),
			getMaxHeight: () => Math.max(6, Math.floor(this.ui.terminal.rows * 0.92) - 2),
			requestRender: () => this.ui.requestRender(),
			onClose: () => close(),
		});
		const close = () => {
			if (closed) return;
			closed = true;
			lightbox.dispose();
			overlay?.hide();
			if (this.imageLightbox === lightbox) {
				this.imageLightbox = undefined;
				this.imageLightboxOverlay = undefined;
				this.dismissImageLightbox = undefined;
			}
			this.ui.requestRender();
		};
		try {
			overlay = this.ui.showOverlay(lightbox, {
				width: "92%",
				maxHeight: "92%",
				anchor: "center",
				margin: 1,
				fitContentWidth: true,
				onDismiss: () => close(),
			});
		} catch (error) {
			lightbox.dispose();
			throw error;
		}
		this.imageLightbox = lightbox;
		this.imageLightboxOverlay = overlay;
		this.dismissImageLightbox = close;
	}

	/** `/remote`: the daemon's control center, for the conversation the TUI shows. */
	private async showRemoteControlCenter(): Promise<void> {
		const daemon = this.connector.daemon;
		if (daemon === undefined) {
			this.showError("Remote access needs the volt daemon: this terminal's conversations do not run in it.");
			return;
		}
		await this.clientConnected.promise;
		const conversation = await this.sessions.info();
		// QR encoding and the remote administration panel are only used here.
		const { createRemoteControlBackend, RemoteControlCenterComponent } = await import(
			"./components/remote-control-center.ts"
		);
		this.showSelector((done) => {
			const center = new RemoteControlCenterComponent(createRemoteControlBackend(daemon, getAgentDir()), {
				getTerminalRows: () => this.ui.terminal.rows,
				getCurrentWorkspaceName: () => this.connector.daemonWorkspaceName(),
				getCurrentWorkspacePath: () => conversation.cwd,
				getCurrentSessionId: () => this.store.conversation,
				requestRender: () => this.ui.requestRender(),
				copyText: copyToClipboard,
				onClose: done,
			});
			void center.start();
			return { component: center, focus: center, dispose: () => center.dispose() };
		});
	}

	/** The replacement snapshot and the scope query can arrive in either order. */
	private async waitForSettings(): Promise<void> {
		const { client, conversation } = this.store;
		while (conversation !== undefined && conversation === this.store.conversation && !this.isShuttingDown) {
			if (this.settingsCheck) await this.settingsCheck.done.promise;
			else if (client.sessionGeneration === undefined && !client.disconnected) {
				try {
					await client.caughtUp();
				} catch {
					if (!this.settingsCheck) return;
				}
			} else return;
		}
	}

	/**
	 * `/settings`: the settings the host reads change through its intents
	 * (`set_settings` and the conversation's setting intents) and show as its
	 * `settings` catalog holds them; the TUI's display settings change in its
	 * own settings manager.
	 */
	private async showSettingsSelector(): Promise<void> {
		const view = this.activeView;
		const focus = this.ui.getFocusedComponent();
		await this.clientConnected.promise;
		const { client, conversation } = this.store;
		if (this.settingsView || conversation === undefined || client.disconnected) return;
		const opening = ++this.settingsOpening;
		const ownsOpening = () =>
			this.settingsOpening === opening &&
			view === this.activeView &&
			focus === this.ui.getFocusedComponent() &&
			this.store.conversation === conversation;
		if (this.settingsUnverified && !this.settingsCheck) this.refreshSettings("reconnect");
		// An ordinary edit also announces settings. The opening's own read can verify the profile independently.
		if (this.settingsCheck?.reason !== "settings") await this.waitForSettings();
		if (!ownsOpening() || this.settingsUnverified || client.disconnected) return;
		const { settingsManager, settingsScope, settingsGeneration } = this;
		const ref = this.store.state.model;
		const live = () => this.settingsGeneration === settingsGeneration && !this.isShuttingDown;
		const inScope = () => live() && this.store.conversation === conversation;
		const current = () => this.settingsOpening === opening && inScope();
		const matchesProfile = (profile: string) => {
			if (profile === (settingsScope.profile ?? "")) return true;
			// The host can activate a profile before announcing its reload.
			if (current()) {
				this.settingsUnverified = true;
				this.retireSettings();
			}
			return false;
		};
		const connected = () => !client.disconnected && this.hostWait.reconnect === undefined;
		const ready = () =>
			connected() && client.sessionGeneration !== undefined && !this.settingsCheck && !this.settingsUnverified;
		const assertReady = () => {
			if (!inScope() || !ready()) throw new Error("Settings are no longer available");
		};
		// The in-process getter follows the host's live profile, so display edits can still apply synchronously.
		// A separate terminal's settings file only knows the default, not the host's current destination.
		let inProcess: Pick<SettingsManager, "getActiveProfile"> | undefined;
		const writeIfCurrent = async <T>(write: () => Promise<T>, isLatest = inScope): Promise<T> => {
			// If a scope check starts during the query, wait for it and recheck before writing.
			do {
				if (connected() && inScope() && !ready()) await this.waitForSettings();
				assertReady();
				const profile = inProcess ? (inProcess.getActiveProfile() ?? "") : (await client.query("settings")).profile;
				if (!isLatest()) throw new Error("Settings edit was superseded");
				if (!matchesProfile(profile)) throw new Error("The active profile changed");
			} while (!ready());
			return write();
		};
		// Don't reopen Warnings before the previous selector's queued writes reach the host.
		const pending = this.pendingWarningWrite;
		if (pending?.inScope()) {
			// The edit reports its own failure. Reopen from what actually applies either way.
			await pending.write.catch(() => {});
			if (!ownsOpening() || !inScope()) return;
		}
		let initialSettings: QueryResult<"settings">;
		let models: readonly RpcCatalogModel[];
		try {
			[initialSettings, { models }, inProcess] = await Promise.all([
				client.query("settings"),
				client.query("models"),
				this.connector[readInProcessSettings]?.(conversation),
			]);
		} catch (error) {
			if (ownsOpening() && inScope()) this.showError(`Could not read settings: ${errorText(error)}`);
			return;
		}
		if (
			!ownsOpening() ||
			!inScope() ||
			!matchesProfile(initialSettings.profile) ||
			!connected() ||
			client.sessionGeneration === undefined ||
			(this.settingsCheck && this.settingsCheck.reason !== "settings")
		)
			return;
		const model = ref === null ? undefined : models.find((m) => m.provider === ref.provider && m.id === ref.modelId);
		const currentModel = ref === null ? undefined : `${ref.provider}/${ref.modelId}`;
		const availableModels = models.map((candidate) => `${candidate.provider}/${candidate.id}`);
		const availableThemes = getAvailableThemes();
		const project = (hostSettings: QueryResult<"settings">): SettingsConfig => {
			const keepAlive = hostSettings.promptCacheKeepAlive ?? "off";
			return {
				autoCompact: hostSettings.autoCompaction,
				currentModel,
				compactionThresholdTokens: hostSettings.compactionThresholdTokens ?? 0,
				personality: hostSettings.personality ?? "default",
				showImages: settingsManager.getShowImages(),
				imageWidthCells: settingsManager.getImageWidthCells(),
				autoResizeImages: hostSettings.imageAutoResize ?? true,
				blockImages: hostSettings.blockImages ?? false,
				enableSkillCommands: settingsManager.getEnableSkillCommands(),
				steeringMode: hostSettings.steeringMode,
				followUpMode: hostSettings.followUpMode,
				transport: hostSettings.transport ?? "auto",
				httpIdleTimeoutMs: hostSettings.httpIdleTimeoutMs ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS,
				thinkingLevel: this.store.state.thinkingLevel,
				availableThinkingLevels: model?.availableThinkingLevels ?? ["off"],
				reviewModel: hostSettings.reviewModel ?? undefined,
				availableModels,
				// The one that shows, not the saved one: leaving the list with Escape restores it.
				currentTheme: getCurrentThemeName() ?? "dark",
				availableThemes,
				hideThinkingBlock: this.hideThinkingBlock,
				collapseChangelog: settingsManager.getCollapseChangelog(),
				enableInstallTelemetry: hostSettings.enableInstallTelemetry ?? true,
				doubleEscapeAction: settingsManager.getDoubleEscapeAction(),
				treeFilterMode: settingsManager.getTreeFilterMode(),
				showHardwareCursor: settingsManager.getShowHardwareCursor(),
				defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
				editorPaddingX: settingsManager.getEditorPaddingX(),
				autocompleteMaxVisible: settingsManager.getAutocompleteMaxVisible(),
				quietStartup: settingsManager.getQuietStartup(),
				clearOnShrink: settingsManager.getClearOnShrink(),
				showTerminalProgress: settingsManager.getShowTerminalProgress(),
				programStatus: settingsManager.getProgramStatus(),
				reportWorkingDirectory: settingsManager.getReportWorkingDirectory(),
				turnDoneAlert: settingsManager.getTurnDoneAlert(),
				promptCacheKeepAlive: {
					enabled: keepAlive !== "off",
					idleWindowMs: keepAlive === "off" ? 0 : keepAlive * 60_000,
				},
				tuiMode: this.ui.mode,
				fullscreenExitOutput: settingsManager.getFullscreenExitOutput(),
				fullscreenScrollbar: settingsManager.getFullscreenScrollbar(),
				collapseFinishedTurns: settingsManager.getCollapseFinishedTurns(),
				warnings: hostSettings.warnings ?? settingsManager.getWarnings(),
			};
		};
		const setHostSettings = async (values: HostSettingsValues) => {
			await client.intent("set_settings", values);
		};
		this.showSelector((done) => {
			let closed = false;
			const onEdit = async (edit: SettingsEdit): Promise<void> => {
				if (closed || !current()) return;
				const { id, label, requested } = edit;
				const generation = Symbol(id);
				this.latestSettingsEdits.set(id, generation);
				const isLatest = () => inScope() && this.latestSettingsEdits.get(id) === generation;
				let intent: Promise<void> | undefined;
				let failure: string | undefined;
				try {
					// Don't queue behind an older edit's slow background scope read. Check the destination anew.
					if (this.settingsUnverified && !this.settingsCheck) this.refreshSettings("reconnect");
					else if (this.settingsCheck?.reason === "settings") this.refreshSettings("settings");
					const write = () => {
						intent = edit.write() ?? undefined;
						if (edit.list === "warnings" && intent) this.pendingWarningWrite = { inScope, write: intent };
						return intent ?? settingsManager.flush();
					};
					// Warnings queue immediately; they and Thinking check at each delayed write instead.
					if (edit.list === "warnings" || id === "thinking") await write();
					else await writeIfCurrent(write, isLatest);
				} catch (error) {
					failure = `Could not save ${label}: ${errorText(error)}`;
				}
				if (intent && this.pendingWarningWrite?.write === intent) this.pendingWarningWrite = undefined;
				if (inScope() && !ready()) await this.waitForSettings();
				// Even a superseded write can be the last accepted choice if the next write fails.
				if (!closed && current()) edit.settleWrite(failure === undefined);
				if (!isLatest()) return;

				// After a failed check the opening value may be stale; a rejected intent can also change the live value.
				let snapshot: SettingsConfig | undefined;
				let effective: string | undefined;
				try {
					const settings = intent || failure ? await client.query("settings") : initialSettings;
					if (!isLatest() || !matchesProfile(settings.profile)) return;
					if (!ready()) await this.waitForSettings();
					if (!isLatest()) return;
					snapshot = project(settings);
					effective = edit.read(snapshot);
				} catch (error) {
					if (isLatest() && !ready()) await this.waitForSettings();
					failure = `${failure ? `${failure}. ` : ""}Could not verify ${label}: ${errorText(error)}`;
				}
				if (!isLatest()) return;

				// Escape closes the list, not the user's request for feedback in this conversation.
				let feedback: string | undefined;
				if (failure) {
					feedback = theme.fg("error", failure);
					this.showError(failure);
				} else if (effective !== requested) {
					let warning = `${label}: saved ${requested}, but it does not apply here. Effective value when checked: ${effective}.`;
					if (id === "block-images" && effective === "false") warning += "\nImages can still reach the model.";
					feedback = theme.fg("warning", warning);
					this.showWarning(warning);
				} else if (["personality", "review-model", "http-idle-timeout", "tui-mode"].includes(id)) {
					this.showStatus(`${label}: ${effective}`);
				}
				if (!closed && current()) {
					edit.finish(effective, feedback, snapshot);
					this.ui.requestRender();
				}
			};
			const selector = new SettingsSelectorComponent(
				project(initialSettings),
				{
					requestRender: () => this.ui.requestRender(),
					allowInput: (data) =>
						!closed &&
						(this.keybindings.matches(data, "tui.select.cancel")
							? live()
							: current() &&
								connected() &&
								client.sessionGeneration !== undefined &&
								(!this.settingsCheck || this.settingsCheck.reason === "settings")),
					onEdit,
					onAutoCompactChange: async (enabled) => {
						await client.intent("set_auto_compaction", {
							enabled,
							...(ref === null ? {} : { provider: ref.provider, modelId: ref.modelId }),
							expectedProfile: initialSettings.profile,
						});
					},
					onCompactionThresholdChange: async (tokens) => {
						if (ref === null) return;
						await client.intent("set_compaction_threshold", {
							tokens,
							provider: ref.provider,
							modelId: ref.modelId,
							expectedProfile: initialSettings.profile,
						});
					},
					onPersonalityChange: (personality) => setHostSettings({ personality }),
					onShowImagesChange: (enabled) => {
						settingsManager.setShowImages(enabled);
						this.transcript.applyDisplaySettings();
					},
					onImageWidthCellsChange: (width) => {
						settingsManager.setImageWidthCells(width);
						this.transcript.applyDisplaySettings();
					},
					onAutoResizeImagesChange: (imageAutoResize) => setHostSettings({ imageAutoResize }),
					onBlockImagesChange: (blockImages) => setHostSettings({ blockImages }),
					onEnableSkillCommandsChange: (enabled) => {
						settingsManager.setEnableSkillCommands(enabled);
						this.setupAutocompleteProvider();
					},
					onSteeringModeChange: async (mode) => {
						await client.intent("set_steering_mode", { mode });
					},
					onFollowUpModeChange: async (mode) => {
						await client.intent("set_follow_up_mode", { mode });
					},
					onTransportChange: (transport) => setHostSettings({ transport }),
					onHttpIdleTimeoutMsChange: (httpIdleTimeoutMs) => setHostSettings({ httpIdleTimeoutMs }),
					onThinkingLevelChange: async (level) => {
						const generation = this.latestSettingsEdits.get("thinking");
						await this.input.selectThinkingLevel(level, (write) =>
							writeIfCurrent(write, () => inScope() && this.latestSettingsEdits.get("thinking") === generation),
						);
						this.updateEditorBorderColor();
					},
					onReviewModelChange: (modelReference) => setHostSettings({ reviewModel: modelReference ?? null }),
					onThemeChange: (themeName) => {
						const result = setTheme(themeName, true);
						settingsManager.setTheme(themeName);
						this.localThemeOverride = true;
						if (!result.success) {
							this.showError(`Failed to load theme "${themeName}": ${result.error}\nFell back to dark theme.`);
						}
					},
					onThemePreview: (themeName) => {
						setTheme(themeName, true);
					},
					onHideThinkingBlockChange: (hidden) => {
						this.hideThinkingBlock = hidden;
						settingsManager.setHideThinkingBlock(hidden);
						this.transcript.applyDisplaySettings();
					},
					onCollapseChangelogChange: (collapsed) => {
						settingsManager.setCollapseChangelog(collapsed);
					},
					onEnableInstallTelemetryChange: (enableInstallTelemetry) => setHostSettings({ enableInstallTelemetry }),
					onQuietStartupChange: (enabled) => {
						settingsManager.setQuietStartup(enabled);
					},
					onDefaultProjectTrustChange: (defaultProjectTrust) => {
						settingsManager.setDefaultProjectTrust(defaultProjectTrust);
					},
					onDoubleEscapeActionChange: (action) => {
						settingsManager.setDoubleEscapeAction(action);
					},
					onTreeFilterModeChange: (mode) => {
						settingsManager.setTreeFilterMode(mode);
					},
					onShowHardwareCursorChange: (enabled) => {
						settingsManager.setShowHardwareCursor(enabled);
						this.ui.setShowHardwareCursor(settingsManager.getShowHardwareCursor());
					},
					onEditorPaddingXChange: (padding) => {
						settingsManager.setEditorPaddingX(padding);
						const effective = settingsManager.getEditorPaddingX();
						this.defaultEditor.setPaddingX(effective);
						if (this.editor !== this.defaultEditor) this.editor.setPaddingX?.(effective);
					},
					onAutocompleteMaxVisibleChange: (maxVisible) => {
						settingsManager.setAutocompleteMaxVisible(maxVisible);
						const effective = settingsManager.getAutocompleteMaxVisible();
						this.defaultEditor.setAutocompleteMaxVisible(effective);
						if (this.editor !== this.defaultEditor) this.editor.setAutocompleteMaxVisible?.(effective);
					},
					onClearOnShrinkChange: (enabled) => {
						settingsManager.setClearOnShrink(enabled);
						this.ui.setClearOnShrink(settingsManager.getClearOnShrink());
					},
					onShowTerminalProgressChange: (enabled) => {
						settingsManager.setShowTerminalProgress(enabled);
						this.syncProgramStatus();
					},
					onProgramStatusChange: (enabled) => {
						settingsManager.setProgramStatus(enabled);
						this.syncProgramStatus();
					},
					onReportWorkingDirectoryChange: (enabled) => {
						settingsManager.setReportWorkingDirectory(enabled);
						this.syncWorkingDirectory();
					},
					onTurnDoneAlertChange: (mode) => {
						settingsManager.setTurnDoneAlert(mode);
					},
					onPromptCacheKeepAliveChange: (promptCacheKeepAlive) => setHostSettings({ promptCacheKeepAlive }),
					onTuiModeChange: (mode) => {
						if (!this.switchTuiMode(mode)) throw new Error("Close active overlays before changing TUI mode");
						settingsManager.setTuiMode(mode);
					},
					onFullscreenExitOutputChange: (output) => {
						settingsManager.setFullscreenExitOutput(output);
					},
					onFullscreenScrollbarChange: (mode) => {
						settingsManager.setFullscreenScrollbar(mode);
						this.applyFullscreenScrollbarSetting();
					},
					onCollapseFinishedTurnsChange: (collapse) => {
						settingsManager.setCollapseFinishedTurns(collapse);
						this.finishedTurnsExpanded = false;
						this.transcript.refold();
					},
					onWarningsChange: (patch) =>
						writeIfCurrent(async () => {
							// set_settings replaces warnings. Keep only the sibling saved at this destination, as of this write.
							const fresh = this.connector[readInProcessSettings]
								? await this.connector[readInProcessSettings](conversation)
								: this.createDisplaySettings(settingsScope);
							assertReady();
							const error = fresh.getLoadError("global");
							if (error) throw error;
							const { profile } = initialSettings;
							if (this.connector[readInProcessSettings] && !matchesProfile(fresh.getActiveProfile() ?? "")) {
								throw new Error("The active profile changed. Reopen /settings and try again.");
							}
							const raw = fresh.getGlobalSettings();
							const saved = profile ? raw.profiles?.[profile]?.warnings : raw.warnings;
							return setHostSettings({ warnings: { ...saved, ...patch } });
						}),
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
				this.ui.terminal.rows,
			);
			this.settingsView = { selector, themes: availableThemes, dismiss: done, retired: false };
			return {
				component: selector,
				focus: selector,
				dispose: () => {
					this.settingsView = undefined;
					closed = true;
				},
			};
		});
	}

	private async handleProfileCommand(profileName?: string): Promise<void> {
		await this.clientConnected.promise;
		const operation = this.store.phase?.operation ?? null;
		if (operation === "compaction") {
			this.showWarning("Wait for compaction to finish before switching profiles.");
			return;
		}
		if (operation !== null) {
			this.showWarning("Wait for the current response to finish before switching profiles.");
			return;
		}
		let settings: QueryResult<"settings">;
		try {
			settings = await this.store.client.query("settings");
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}

		if (profileName) {
			if (!settings.profiles?.includes(profileName)) {
				this.showWarning(`Profile "${profileName}" is not defined. Run /profile to create it.`);
				return;
			}
			await this.switchProfile(profileName, { current: settings.profile });
			return;
		}

		await this.showProfileSelector(settings.profile, settings.profiles ?? []);
	}

	private async showProfileSelector(currentProfile: string, profileNames: readonly string[]): Promise<void> {
		const profileByLabel = new Map<string, string>();
		const options: string[] = [];

		for (const [index, profileName] of profileNames.entries()) {
			const currentSuffix = profileName === currentProfile ? " (current)" : "";
			const label = `${index + 1}. ${profileName}${currentSuffix}`;
			profileByLabel.set(label, profileName);
			options.push(label);
		}

		const createCurrentLabel =
			currentProfile && !profileNames.includes(currentProfile) ? `Create "${currentProfile}"` : undefined;
		if (createCurrentLabel) {
			options.push(createCurrentLabel);
		}
		options.push("Create new profile", "Cancel");

		const selection = await this.showExtensionSelector(`Current profile: ${currentProfile || "none"}`, options);
		if (!selection || selection === "Cancel") {
			return;
		}

		const selectedProfile = profileByLabel.get(selection);
		if (selectedProfile) {
			await this.switchProfile(selectedProfile, { current: currentProfile });
			return;
		}

		if (selection === createCurrentLabel && currentProfile) {
			await this.switchProfile(currentProfile, { create: true });
			return;
		}

		const createdProfile = await this.showExtensionInput("Create profile", "Profile name");
		if (createdProfile === undefined) {
			this.showStatus("Profile creation cancelled");
			return;
		}
		await this.switchProfile(createdProfile, { create: true });
	}

	/**
	 * Switch the settings profile through the host's `set_profile`, which
	 * reloads the conversation and applies the profile's model scope and
	 * default model; `create` makes the profile first. The TUI reloads its own
	 * settings, keybindings, and themes as the conversation reloads.
	 */
	private async switchProfile(profileName: string, options: { current?: string; create?: boolean }): Promise<void> {
		const name = profileName.trim();
		if (!name) {
			this.showWarning("Profile name cannot be empty");
			return;
		}
		if (!options.create && options.current === name) {
			this.showStatus(`Current profile: ${name}`);
			return;
		}
		this.showStatus(`Switching profile to ${name}...`);
		let switched: { profile: string; created: boolean; warnings: readonly string[] } | undefined;
		try {
			switched = (
				await this.store.client.intent("set_profile", { name, ...(options.create ? { create: true } : {}) })
			).result;
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		const profile = switched?.profile ?? name;
		const createdPrefix = switched?.created ? `Created profile ${profile}. ` : "";
		this.showStatus(`${createdPrefix}Profile: ${profile}. Reloaded keybindings, extensions, skills, prompts, themes`);
		for (const warning of switched?.warnings ?? []) this.showWarning(warning);
		this.updateEditorBorderColor();
	}

	/** The models the model selector offers: the conversation's `models` catalog and its model. */
	private async modelSelectorCatalog(): Promise<ModelSelectorCatalog> {
		const { models, cycleScope, error } = await this.store.client.query("models");
		return { models, scoped: scopedModels(models, cycleScope), current: this.store.state.model, error };
	}

	private async handleModelCommand(searchTerm?: string): Promise<void> {
		await this.clientConnected.promise;
		let catalog: ModelSelectorCatalog;
		try {
			catalog = await this.modelSelectorCatalog();
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		if (searchTerm) {
			// The models the cycle steps through when a scope limits it, else every selectable one.
			const candidates =
				catalog.scoped.length > 0
					? catalog.models.filter((model) =>
							catalog.scoped.some((scoped) => scoped.provider === model.provider && scoped.modelId === model.id),
						)
					: catalog.models;
			const model = findExactModelReferenceMatch(searchTerm, candidates);
			if (model) {
				await this.selectModel(model);
				if (catalog.error) this.showWarning(catalog.error);
				return;
			}
		}
		this.showModelSelector(catalog, searchTerm);
	}

	/** Switch the conversation to `model`, the default for new conversations too. */
	private async selectModel(model: RpcCatalogModel): Promise<void> {
		try {
			await this.input.selectModel(model);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		this.updateEditorBorderColor();
		this.showStatus(`Model: ${model.id}`);
		this.checkDaxnutsEasterEgg(model);
	}

	private async maybeSaveImplicitProjectTrustAfterReload(): Promise<boolean> {
		if (this.autoTrustOnReloadCwd === undefined) return false;
		const cwd = (await this.sessions.info()).cwd;
		if (this.autoTrustOnReloadCwd !== cwd) {
			return false;
		}
		// Trust entries are never persisted for daemon-managed worktree paths.
		if (isPathUnderWorktreesRoot(getAgentDir(), cwd)) {
			return false;
		}
		if (!this.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(cwd)) {
			return false;
		}

		const trustStore = new ProjectTrustStore(getAgentDir());
		try {
			if (trustStore.get(cwd) !== null) {
				this.autoTrustOnReloadCwd = undefined;
				return false;
			}
			trustStore.set(cwd, true);
			this.autoTrustOnReloadCwd = undefined;
			return true;
		} catch (error) {
			this.showWarning(
				`Could not save project trust after reload: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
	}

	/**
	 * /worktree — open a new session inside a daemon-managed git worktree
	 * (§5.2.1): ensures the daemon is running, creates (or picks) a worktree of
	 * the conversation's workspace via the control socket, then starts a new
	 * session in the worktree checkout
	 * (`new_session{cwd}`), stored where the conversation it leaves is, and
	 * binds it to the worktree once the client moved there.
	 */
	private async handleWorktreeCommand(args: string): Promise<void> {
		await this.clientConnected.promise;
		const operation = this.store.phase?.operation;
		if (operation === "turn" || operation === "compaction" || operation === "navigation") {
			this.showWarning("Wait for the current response to finish before switching to a worktree.");
			return;
		}
		const parts = args.split(/\s+/).filter((part) => part.length > 0);
		let createRequested = false;
		let requestedName: string | undefined;
		if (parts.length > 0) {
			if (parts[0] !== "new" || parts.length > 2) {
				this.showWarning("Usage: /worktree [new [name]]");
				return;
			}
			createRequested = true;
			requestedName = parts[1];
		}

		this.showStatus("Contacting voltd…");
		const cwd = (await this.sessions.info()).cwd;
		const workspaceName = this.connector.daemonWorkspaceName();
		const opened = await openDaemonWorktreeControl({
			cwd,
			agentDir: getAgentDir(),
			...(workspaceName === undefined ? {} : { workspaceName }),
			daemon: this.connector.daemon,
		});
		if (!opened.ok) {
			this.showError(`Worktrees need the volt daemon: ${opened.error}`);
			return;
		}
		const control: DaemonWorktreeControl = opened.control;
		try {
			let target: { id: string; path: string; branch: string; baseRef?: string } | undefined;
			if (createRequested) {
				const created = await control.createWorktree(requestedName);
				if (!created.ok) {
					this.showError(`Failed to create worktree: ${created.error}`);
					return;
				}
				target = created.worktree;
			} else {
				const worktrees = (await control.listWorktrees()).filter((worktree) => worktree.available !== false);
				const createLabel = "Create new worktree";
				const labels = worktrees.map((worktree) => `${worktree.id} (${worktree.branch})`);
				const selection = await this.showExtensionSelector(
					`Open a session in a worktree of ${control.workspaceName}`,
					[createLabel, ...labels],
				);
				if (selection === undefined) {
					this.showStatus("Worktree selection cancelled");
					return;
				}
				if (selection === createLabel) {
					const created = await control.createWorktree(undefined);
					if (!created.ok) {
						this.showError(`Failed to create worktree: ${created.error}`);
						return;
					}
					target = created.worktree;
				} else {
					target = worktrees[labels.indexOf(selection)];
				}
			}
			if (!target) {
				this.showError("No worktree selected");
				return;
			}

			const outcome = await this.sessions.newSessionIn({
				cwd: target.path,
				workspaceName: control.workspaceName,
				...(target.baseRef === undefined ? {} : { baseRef: target.baseRef }),
			});
			if (!outcome.moved) {
				this.showStatus("Worktree session cancelled");
				return;
			}
			if (!(await control.bindSession(target.id, outcome.conversation))) {
				this.showWarning(`The daemon did not bind this session to worktree ${target.id}.`);
			}
			this.showStatus(`New session in worktree ${target.id} (branch ${target.branch}) — ${target.path}`);
			this.ui.requestRender();
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		} finally {
			await control.close().catch(() => {});
		}
	}

	/** `/trust`: save a trust decision for the project the conversation runs in, or its worktree's workspace repository. */
	private async showTrustSelector(): Promise<void> {
		await this.clientConnected.promise;
		const agentDir = getAgentDir();
		const sessionCwd = (await this.sessions.info()).cwd;
		// Worktree sessions take their trust from their workspace; entries are never
		// prompted for or persisted on worktree paths (§5.2.1).
		const cwd = resolveConversationProject(agentDir, sessionCwd).trustPath;
		if (cwd === undefined) {
			this.showWarning(
				"This session runs in a daemon-managed worktree the daemon has no record of; trust decisions are managed on the parent workspace.",
			);
			return;
		}
		const trustStore = new ProjectTrustStore(agentDir);
		const savedDecision = trustStore.getEntry(cwd);
		this.showSelector((done) => {
			const selector = new TrustSelectorComponent({
				cwd,
				savedDecision,
				projectTrusted: this.settingsManager.isProjectTrusted(),
				onSelect: (selection) => {
					trustStore.setMany(selection.updates);
					done();
					this.showStatus(
						`Saved trust decision: ${selection.trusted ? "trusted" : "untrusted"}. ${SAVED_TRUST_GUIDANCE}`,
					);
				},
				onCancel: () => {
					done();
					this.ui.requestRender();
				},
			});
			return { component: selector, focus: selector };
		});
	}

	private showModelSelector(catalog: ModelSelectorCatalog, initialSearchInput?: string): void {
		this.showSelector((done) => {
			const selector = new ModelSelectorComponent(
				this.ui,
				catalog,
				(model) => {
					done();
					void this.selectModel(model);
				},
				() => {
					done();
					this.ui.requestRender();
				},
				initialSearchInput,
			);
			return { component: new FittedDialog(selector, this.ui), focus: selector };
		});
	}

	/**
	 * `/scoped-models`: the models the model cycle steps through, in order.
	 * Changes apply to the conversation at once; saving keeps them as the
	 * settings' `enabledModels`.
	 */
	private async showModelsSelector(): Promise<void> {
		await this.clientConnected.promise;
		const client = this.store.client;
		let models: readonly RpcCatalogModel[];
		let scope: readonly ScopedModel[];
		try {
			const catalog = await client.query("models");
			models = catalog.models;
			scope = scopedModels(catalog.models, catalog.cycleScope);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		if (models.length === 0) {
			this.showStatus("No models available");
			return;
		}

		// The thinking level the scope gives a model stays with it.
		const levels = new Map(scope.map((scoped) => [`${scoped.provider}/${scoped.modelId}`, scoped.thinkingLevel]));
		const scopeOf = (enabledIds: readonly string[] | null): ScopedModel[] => {
			if (enabledIds === null || enabledIds.length === models.length) return [];
			return enabledIds.flatMap((id) => {
				const model = models.find((candidate) => `${candidate.provider}/${candidate.id}` === id);
				if (!model) return [];
				const thinkingLevel = levels.get(id);
				return [
					{
						provider: model.provider,
						modelId: model.id,
						...(thinkingLevel === undefined ? {} : { thinkingLevel }),
					},
				];
			});
		};
		const setScope = async (enabledIds: readonly string[] | null, persist: boolean): Promise<void> => {
			try {
				await client.intent("set_model_scope", { models: scopeOf(enabledIds), ...(persist ? { persist } : {}) });
				if (persist) this.showStatus("Model selection saved to settings");
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
			this.ui.requestRender();
		};

		this.showSelector((done) => {
			const selector = new ScopedModelsSelectorComponent(
				{
					allModels: models,
					enabledModelIds:
						scope.length === 0 ? null : scope.map((scoped) => `${scoped.provider}/${scoped.modelId}`),
				},
				{
					onChange: (enabledIds) => setScope(enabledIds, false),
					onPersist: (enabledIds) => setScope(enabledIds, true),
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			return { component: new FittedDialog(selector, this.ui), focus: selector };
		});
	}

	/**
	 * `/fork`: the user messages of the conversation; a fork taken before one moves the client there, its text in the
	 * editor, above what was typed since.
	 */
	private showUserMessageSelector(): void {
		const userMessages = forkableMessages(this.store.state);

		if (userMessages.length === 0) {
			this.showStatus("No messages to fork from");
			return;
		}

		const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;

		this.showSelector((done) => {
			const selector = new UserMessageSelectorComponent(
				userMessages.map((m) => ({ id: m.entryId, text: m.text })),
				async (entryId) => {
					done();
					try {
						const outcome = await this.sessions.fork(entryId);
						if (!outcome.moved) {
							this.ui.requestRender();
							return;
						}
						this.putTextInEditor([outcome.text]);
						this.showStatus("Forked to new session");
					} catch (error: unknown) {
						this.showError(`Failed to fork session: ${errorText(error)}`);
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				initialSelectedId,
			);
			return { component: new FittedDialog(selector, this.ui), focus: selector.getMessageList() };
		});
	}

	private async handleCloneCommand(): Promise<void> {
		await this.clientConnected.promise;
		if (!this.store.state.leafId) {
			this.showStatus("Nothing to clone yet");
			return;
		}
		try {
			if (!(await this.sessions.clone()).moved) {
				this.ui.requestRender();
				return;
			}
			this.showStatus("Cloned to new session");
		} catch (error: unknown) {
			this.showError(`Failed to clone session: ${errorText(error)}`);
		}
	}

	/**
	 * `/tree`: the conversation's entry tree as the client fold holds it.
	 * Picking an entry moves the active branch there (`navigate_tree`),
	 * summarizing the branch it leaves when asked; the interrupt key stops
	 * the summary. Labels change through `set_label`.
	 */
	private showTreeSelector(initialSelectedId?: string): void {
		const state = this.store.state;
		const tree = entryTree(state);
		const realLeafId = state.leafId;
		const initialFilterMode = this.settingsManager.getTreeFilterMode();

		if (tree.length === 0) {
			this.showStatus("No entries in session");
			return;
		}

		this.showSelector((done) => {
			const selector = new TreeSelectorComponent(
				tree,
				realLeafId,
				this.ui.terminal.rows,
				async (entryId) => {
					// Selecting the current leaf is a no-op (already there)
					if (entryId === realLeafId) {
						done();
						this.showStatus("Already at this point");
						return;
					}

					// Ask about summarization
					done(); // Close selector first

					// Loop until user makes a complete choice or cancels to tree
					let wantsSummary = false;
					let customInstructions: string | undefined;

					// Check if we should skip the prompt (user preference to always default to no summary)
					if (!this.settingsManager.getBranchSummarySkipPrompt()) {
						while (true) {
							const summaryChoice = await this.showExtensionSelector("Summarize branch?", [
								"No summary",
								"Summarize",
								"Summarize with custom prompt",
							]);

							if (summaryChoice === undefined) {
								// User pressed escape - re-show tree selector with same selection
								this.showTreeSelector(entryId);
								return;
							}

							wantsSummary = summaryChoice !== "No summary";

							if (summaryChoice === "Summarize with custom prompt") {
								customInstructions = await this.showExtensionEditor("Custom summarization instructions");
								if (customInstructions === undefined) {
									// User cancelled - loop back to summary selector
									continue;
								}
							}

							// User made a complete choice
							break;
						}
					}

					// The interrupt key stops a summary: the conversation's operation is the navigation meanwhile.
					let summaryLoader: Loader | undefined;
					if (wantsSummary) {
						this.chatContainer.addChild(new Spacer(1));
						summaryLoader = new Loader(
							this.ui,
							(spinner) => theme.fg("accent", spinner),
							(text) => theme.fg("muted", text),
							this.branchSummaryMessage(),
						);
						this.statusContainer.addChild(summaryLoader);
						this.branchSummaryLoader = summaryLoader;
						this.ui.requestRender();
					}

					try {
						const result = await this.sessions.navigate(entryId, {
							summarize: wantsSummary,
							...(customInstructions === undefined ? {} : { customInstructions }),
						});

						if (result.aborted) {
							// Summarization aborted - re-show tree selector with same selection
							this.showStatus("Branch summarization cancelled");
							this.showTreeSelector(entryId);
							return;
						}
						if (result.cancelled) {
							this.showStatus("Navigation cancelled");
							return;
						}

						// The transcript drew the branch from the snapshot the host sent for the move.
						if (result.editorText && !this.editor.getText().trim()) {
							this.editor.setText(result.editorText);
						}
						this.showStatus("Navigated to selected point");
					} catch (error) {
						this.showError(error instanceof Error ? error.message : String(error));
					} finally {
						if (summaryLoader) {
							summaryLoader.stop();
							if (this.branchSummaryLoader === summaryLoader) this.branchSummaryLoader = undefined;
							this.statusContainer.clear();
						}
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				(entryId, label) => {
					void this.sessions.label(entryId, label).then(
						() => this.ui.requestRender(),
						(error: unknown) => this.showError(errorText(error)),
					);
				},
				initialSelectedId,
				initialFilterMode,
			);
			return { component: selector, focus: selector };
		});
	}

	/**
	 * `/resume`: the stored sessions of the conversation's workspace, or of
	 * every session directory, as the `sessions` query lists and searches
	 * them, without the open conversation while it has no messages; picking
	 * one moves the client there. Renaming and deleting go through their
	 * intents; the host deletes only sessions of this workspace, so the
	 * picker refuses the others.
	 */
	private showSessionSelector(): void {
		const current = this.store.conversation;
		/** The sessions of this workspace, once listed: the ones the host deletes. */
		let workspace: ReadonlySet<string> | undefined;
		const loader =
			(scope: "workspace" | "all") =>
			async (_onProgress?: unknown, query?: string): Promise<SessionSelectorItem[]> => {
				const sessions = await this.sessions.list(scope, query);
				if (scope === "workspace" && !query?.trim()) {
					workspace = new Set(sessions.map((session) => session.sessionId));
				}
				return sessions.filter((session) => !session.current || session.messageCount > 0).map(sessionItem);
			};
		this.showSelector((done) => {
			const selector = new SessionSelectorComponent(
				loader("workspace"),
				loader("all"),
				async (session) => {
					done();
					await this.handleResumeSession(session.id, session.cwd || undefined);
				},
				() => {
					done();
					this.ui.requestRender();
				},
				() => {
					done();
					this.runKeyAction(() => this.requestQuit());
				},
				() => this.ui.requestRender(),
				{
					renameSession: (session, name) => this.sessions.rename(name, session.id),
					showRenameHint: true,
					keybindings: this.keybindings,
					deleteSession: (session) => this.sessions.deleteSession(session.id),
					deleteRefusal: (session) =>
						workspace === undefined || workspace.has(session.id) ? undefined : OTHER_FOLDER_DELETE_REFUSAL,
				},
				current,
			);
			return { component: new FittedDialog(selector, this.ui), focus: selector };
		});
	}

	/**
	 * Move the client to the stored session `sessionId`. When its working
	 * directory (`sessionCwd`, when known) is gone, the user may continue in
	 * the current one instead. Resolves where the client went, if it moved.
	 */
	private async handleResumeSession(sessionId: string, sessionCwd?: string): Promise<MoveOutcome> {
		await this.clientConnected.promise;
		const stays: MoveOutcome = { moved: false };
		try {
			const outcome = await this.sessions.switchTo(sessionId);
			if (outcome.moved) this.showStatus("Resumed session");
			return outcome;
		} catch (error: unknown) {
			if (!isMissingCwd(error)) {
				this.showError(`Failed to resume session: ${errorText(error)}`);
				return stays;
			}
			const cwd = await this.continueInCurrentCwd(error.message, sessionCwd);
			if (cwd === undefined) {
				this.showStatus("Resume cancelled");
				return stays;
			}
			try {
				const outcome = await this.sessions.switchTo(sessionId, cwd);
				if (outcome.moved) this.showStatus("Resumed session in current cwd");
				return outcome;
			} catch (retryError: unknown) {
				this.showError(`Failed to resume session: ${errorText(retryError)}`);
				return stays;
			}
		}
	}

	/** The providers `/login` offers for `authType`, as the host's `auth.providers` query lists them. */
	private async loginProviderOptions(authType: "oauth" | "api_key"): Promise<AuthSelectorProvider[]> {
		const { providers } = await this.store.client.query("auth.providers");
		return providers
			.filter((provider) =>
				authType === "oauth" ? provider.oauth : provider.apiKey || provider.id === BEDROCK_PROVIDER_ID,
			)
			.map((provider) => ({ ...provider, authType }));
	}

	private showLoginAuthTypeSelector(): void {
		const subscriptionLabel = "Use a subscription";
		const apiKeyLabel = "Use an API key";
		this.showSelector((done) => {
			const selector = new ExtensionSelectorComponent(
				"Select authentication method:",
				[subscriptionLabel, apiKeyLabel],
				(option) => {
					done();
					const authType = option === subscriptionLabel ? "oauth" : "api_key";
					this.runKeyAction(() => this.showLoginProviderSelector(authType));
				},
				() => {
					done();
					this.ui.requestRender();
				},
			);
			return { component: selector, focus: selector };
		});
	}

	private async showLoginProviderSelector(authType: "oauth" | "api_key"): Promise<void> {
		await this.clientConnected.promise;
		const providerOptions = await this.loginProviderOptions(authType);
		if (providerOptions.length === 0) {
			this.showStatus(
				authType === "oauth" ? "No subscription providers available." : "No API key providers available.",
			);
			return;
		}

		this.showSelector((done) => {
			const selector = new OAuthSelectorComponent(
				"login",
				providerOptions,
				(providerId: string) => {
					done();
					const provider = providerOptions.find((candidate) => candidate.id === providerId);
					if (!provider) return;
					if (provider.id === BEDROCK_PROVIDER_ID && authType === "api_key") {
						this.showBedrockSetupDialog(provider.id, provider.name);
					} else {
						void this.login(provider.id, provider.name, authType);
					}
				},
				() => {
					done();
					this.showLoginAuthTypeSelector();
				},
			);
			return { component: new FittedDialog(selector, this.ui), focus: selector };
		});
	}

	private async showOAuthSelector(mode: "login" | "logout"): Promise<void> {
		if (mode === "login") {
			this.showLoginAuthTypeSelector();
			return;
		}

		await this.clientConnected.promise;
		const client = this.store.client;
		const providerOptions: AuthSelectorProvider[] = (await client.query("auth.providers")).providers.flatMap(
			(provider) => (provider.stored === undefined ? [] : [{ ...provider, authType: provider.stored }]),
		);
		if (providerOptions.length === 0) {
			this.showStatus(
				"No stored credentials to remove. /logout only removes credentials saved by /login; environment variables and models.json config are unchanged.",
			);
			return;
		}

		this.showSelector((done) => {
			const selector = new OAuthSelectorComponent(
				mode,
				providerOptions,
				async (providerId: string) => {
					done();
					const provider = providerOptions.find((candidate) => candidate.id === providerId);
					if (!provider) return;
					try {
						const removed = (await client.intent("auth.logout", { provider: provider.id })).result?.removed;
						this.showStatus(
							removed === "oauth"
								? `Logged out of ${provider.name}`
								: `Removed stored API key for ${provider.name}. Environment variables and models.json config are unchanged.`,
						);
					} catch (error: unknown) {
						this.showError(`Logout failed: ${error instanceof Error ? error.message : String(error)}`);
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
			);
			return { component: new FittedDialog(selector, this.ui), focus: selector };
		});
	}

	/**
	 * Sign in to `provider` through the host's `auth.login`: the host runs the
	 * provider's login and asks this client alone, with `provider_auth`
	 * requests while a sign-in page or device code waits (the sign-in dialog)
	 * and `input` requests, masked for an API key.
	 */
	private async login(provider: string, name: string, method: "oauth" | "api_key"): Promise<void> {
		this.signIn = { provider, name };
		const action = method === "oauth" ? `Logged in to ${name}` : `Saved API key for ${name}`;
		try {
			const result = (await this.store.client.intent("auth.login", { provider, method })).result;
			if (result === undefined || "cancelled" in result) return;
			this.updateEditorBorderColor();
			if (result.model !== undefined) {
				this.showStatus(`${action}. Selected ${result.model.modelId}. Credentials saved to ${getAuthPath()}`);
				this.checkDaxnutsEasterEgg({ provider: result.model.provider, id: result.model.modelId });
			} else {
				this.showStatus(`${action}. Credentials saved to ${getAuthPath()}`);
			}
			if (result.warning !== undefined) this.showWarning(result.warning);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			this.showError(
				method === "oauth"
					? `Failed to login to ${name}: ${message}`
					: `Failed to save API key for ${name}: ${message}`,
			);
		} finally {
			this.signIn = undefined;
			this.closeSignInView();
		}
	}

	/**
	 * Show a `provider_auth` request in the sign-in dialog until the user
	 * answers or cancels it, or the host ends it: a sign-in page to open (only
	 * an http or https address opens), a device code to enter there, or a
	 * page whose redirect URL or code the user pastes as the answer.
	 */
	private showProviderAuth(
		request: Extract<HostRequest, { kind: "provider_auth" }>,
		signal: AbortSignal,
	): Promise<HostResponse | undefined> {
		return new Promise((resolve) => {
			if (signal.aborted) {
				resolve(undefined);
				return;
			}
			const view = this.openSignInView(request.provider);
			const shown = ++view.shown;
			// The page opens for a sign-in `/login` started here; any other only shows its link.
			const open = this.signIn?.provider === request.provider;
			let settled = false;
			const settle = (response: HostResponse | undefined): void => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", end);
				if (view.cancel === cancel) view.cancel = undefined;
				resolve(response);
				// A sign-in that goes on (a device code after a page) shows its next request in the same dialog.
				setImmediate(() => {
					if (this.signInView === view && view.shown === shown) this.closeSignInView();
				});
			};
			const cancel = (): void => settle({ cancelled: true });
			const end = (): void => settle(undefined);
			signal.addEventListener("abort", end, { once: true });
			view.cancel = cancel;
			switch (request.flow) {
				case "device":
					view.dialog.showDeviceCode({ verificationUri: request.url, userCode: request.userCode ?? "" });
					view.dialog.showWaiting("Waiting for authentication...");
					return;
				case "browser":
					view.dialog.showAuth(request.url, request.instructions, { open });
					return;
				case "manual":
					view.dialog.showAuth(request.url, request.instructions, { open });
					view.dialog.showManualInput("Paste redirect URL below, or complete login in browser:").then(
						(value) => settle({ value }),
						() => settle({ cancelled: true }),
					);
					return;
			}
		});
	}

	/** The sign-in dialog, shown in place of the editor until the sign-in ends. */
	private openSignInView(provider: string): SignInView {
		if (this.signInView) return this.signInView;
		this.leaveWorkViews();
		const restore = { view: this.activeView, focus: this.ui.getFocusedComponent() };
		const name = this.signIn?.provider === provider ? this.signIn.name : provider;
		const view: SignInView = {
			// Escape cancels the sign-in the dialog shows.
			dialog: new LoginDialogComponent(this.ui, provider, () => view.cancel?.(), name),
			restore,
			shown: 0,
		};
		this.signInView = view;
		this.activateView(this.createDedicatedView(view.dialog), view.dialog);
		return view;
	}

	/** Close the sign-in dialog: the sign-in ended, and the host ends what it asked. */
	private closeSignInView(): void {
		const view = this.signInView;
		if (!view) return;
		this.signInView = undefined;
		this.activateView(view.restore.view, view.restore.focus ?? this.editor);
	}

	private showBedrockSetupDialog(providerId: string, providerName: string): void {
		const previousView = this.activeView;
		const previousFocus = this.ui.getFocusedComponent();
		const restoreEditor = () => this.activateView(previousView, previousFocus ?? this.editor);

		const dialog = new LoginDialogComponent(
			this.ui,
			providerId,
			() => restoreEditor(),
			providerName,
			"Amazon Bedrock setup",
		);
		dialog.showInfo([
			theme.fg("text", "Amazon Bedrock uses AWS credentials instead of a single API key."),
			theme.fg("text", "Configure an AWS profile, IAM keys, bearer token, or role-based credentials."),
			theme.fg("muted", "See:"),
			theme.fg("accent", `  ${path.join(getDocsPath(), "providers.md")}`),
		]);

		this.activateView(this.createDedicatedView(dialog), dialog);
	}

	// =========================================================================
	// Command handlers
	// =========================================================================

	private async reloadRuntimeResources(options?: {
		action?: string;
		progressMessage?: string;
		successMessage?: (savedImplicitProjectTrust: boolean) => string;
	}): Promise<boolean> {
		const action = options?.action ?? "reloading";
		await this.clientConnected.promise;
		const operation = this.store.phase?.operation;
		if (operation === "turn") {
			this.showWarning(`Wait for the current response to finish before ${action}.`);
			return false;
		}
		if (operation === "compaction" || operation === "navigation") {
			this.showWarning(`Wait for compaction to finish before ${action}.`);
			return false;
		}

		this.resetExtensionUI();

		const previousEditor = this.editor;
		// The loading screen takes the keyboard: nothing is typed into an editor the reload may replace.
		const loaded = this.showLoadingScreen(
			options?.progressMessage ?? "Reloading keybindings, extensions, skills, prompts, themes...",
			this.loadingScreen,
		);
		await new Promise((resolve) => process.nextTick(resolve));

		const showEditor = async (editor: Component): Promise<void> => {
			this.leaveWorkViews();
			this.editorContainer.clear();
			this.editorContainer.addChild(editor);
			await loaded(editor);
		};

		this.heldNotices = [];
		try {
			// The host reloads the conversation's resources and settings; the TUI reloads its own.
			await this.sessions.reload();
			// The reloaded commands and shortcuts, as the conversation's intents catalog lists them now, and its resources.
			const [, resources, scope] = await Promise.all([
				this.input.load().catch(() => false),
				this.store.client.query("resources").catch(() => undefined),
				this.readSettingsScope(),
			]);
			this.resources = resources;
			if (scope === undefined || !(await this.followSettings(scope))) await this.settingsManager.reload();
			this.keybindings.reload();
			const keybindingsError = this.keybindings.getError();
			if (isExpandable(this.builtInHeader)) {
				this.builtInHeader.setExpanded(this.toolOutputExpanded);
			}
			this.registerThemes();
			this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
			this.catalogs.refresh("models", "settings");
			const themeName = this.settingsManager.getTheme();
			const themeResult = themeName ? setTheme(themeName, true) : { success: true };
			if (!themeResult.success) {
				this.showError(`Failed to load theme "${themeName}": ${themeResult.error}\nFell back to dark theme.`);
			}
			const editorPaddingX = this.settingsManager.getEditorPaddingX();
			const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
			this.defaultEditor.setPaddingX(editorPaddingX);
			this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
			if (this.editor !== this.defaultEditor) {
				this.editor.setPaddingX?.(editorPaddingX);
				this.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
			}
			this.ui.setShowHardwareCursor(this.settingsManager.getShowHardwareCursor());
			this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
			this.applyFullscreenScrollbarSetting();
			this.setupAutocompleteProvider();
			this.setupExtensionShortcuts();
			this.transcript.rebuild();
			this.showHeldNotices();
			await showEditor(this.editor as Component);
			this.showLoadedResources({ force: false });
			this.showLoadReports("reload", keybindingsError);
			const savedImplicitProjectTrust = await this.maybeSaveImplicitProjectTrustAfterReload();
			const keybindings = keybindingsError === undefined ? "keybindings, " : "";
			const trust = savedImplicitProjectTrust ? "; saved project trust" : "";
			this.showStatus(
				options?.successMessage?.(savedImplicitProjectTrust) ??
					`Reloaded ${keybindings}extensions, skills, prompts, themes${trust}`,
			);
			return true;
		} catch (error) {
			await showEditor(previousEditor as Component);
			this.showHeldNotices();
			this.showError(`Reload failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	}

	private async handleReloadCommand(): Promise<void> {
		await this.reloadRuntimeResources();
	}

	/** `/export [path]`: the host writes the session as HTML, or with a `.jsonl` path its active branch as JSONL. */
	private async handleExportCommand(text: string): Promise<void> {
		const outputPath = this.getPathCommandArgument(text, "/export");
		await this.clientConnected.promise;
		try {
			const filePath = await this.sessions.exportTo(outputPath);
			this.showStatus(`Session exported to: ${filePath}`);
		} catch (error: unknown) {
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	private getPathCommandArgument(text: string, command: "/export" | "/import"): string | undefined {
		if (text === command) {
			return undefined;
		}
		if (!text.startsWith(`${command} `)) {
			return undefined;
		}

		const argsString = text.slice(command.length + 1).trimStart();
		if (!argsString) {
			return undefined;
		}

		const firstChar = argsString[0];
		if (firstChar === '"' || firstChar === "'") {
			const closingQuoteIndex = argsString.indexOf(firstChar, 1);
			if (closingQuoteIndex < 0) {
				return undefined;
			}
			return argsString.slice(1, closingQuoteIndex);
		}

		const firstWhitespaceIndex = argsString.search(/\s/);
		if (firstWhitespaceIndex < 0) {
			return argsString;
		}
		return argsString.slice(0, firstWhitespaceIndex);
	}

	/**
	 * `/import <path>`: the host imports the JSONL session file as a new
	 * session and moves the client there; one whose working directory is gone
	 * runs in the current one when the user agrees.
	 */
	private async handleImportCommand(text: string): Promise<void> {
		const inputPath = this.getPathCommandArgument(text, "/import");
		if (!inputPath) {
			this.showError("Usage: /import <path.jsonl>");
			return;
		}

		const confirmed = await this.showExtensionConfirm("Import session", `Replace current session with ${inputPath}?`);
		if (!confirmed) {
			this.showStatus("Import cancelled");
			return;
		}

		await this.clientConnected.promise;
		const imported = (moved: boolean): void =>
			this.showStatus(moved ? `Session imported from: ${inputPath}` : "Import cancelled");
		try {
			imported((await this.sessions.importSession(inputPath)).moved);
		} catch (error: unknown) {
			if (!isMissingCwd(error)) {
				this.showError(`Failed to import session: ${errorText(error)}`);
				return;
			}
			const cwd = await this.continueInCurrentCwd(error.message, undefined);
			if (cwd === undefined) {
				this.showStatus("Import cancelled");
				return;
			}
			try {
				imported((await this.sessions.importSession(inputPath, cwd)).moved);
			} catch (retryError: unknown) {
				this.showError(`Failed to import session: ${errorText(retryError)}`);
			}
		}
	}

	private async handleShareCommand(): Promise<void> {
		// Check if gh is available and logged in
		const authResult = spawnSync(programPath("gh"), ["auth", "status"], { encoding: "utf-8" });
		if (authResult.error) {
			this.showError("GitHub CLI (gh) is not installed. Install it from https://cli.github.com/");
			return;
		}
		if (authResult.status !== 0) {
			this.showError("GitHub CLI is not logged in. Run 'gh auth login' first.");
			return;
		}

		let scratchDirectory: string;
		try {
			scratchDirectory = this.createScratchDirectory("volt-share-");
		} catch (error: unknown) {
			this.showError(
				`Failed to create private share file: ${error instanceof Error ? error.message : "Unknown error"}`,
			);
			return;
		}
		const tmpFile = path.join(scratchDirectory, "session.html");
		try {
			await this.clientConnected.promise;
			await this.sessions.exportTo(tmpFile);
		} catch (error: unknown) {
			this.removeScratchDirectory(scratchDirectory);
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
			return;
		}

		// Show cancellable loader, replacing the editor
		this.leaveWorkViews();
		const loader = new BorderedLoader(this.ui, theme, "Creating gist...");
		this.editorContainer.clear();
		this.editorContainer.addChild(loader);
		this.ui.setFocus(loader);
		this.ui.requestRender();

		let restored = false;
		const restoreEditor = () => {
			if (restored) return;
			restored = true;
			loader.dispose();
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			this.removeScratchDirectory(scratchDirectory);
		};

		// Create a secret gist asynchronously
		let proc: ReturnType<typeof spawn> | null = null;

		loader.onAbort = () => {
			proc?.kill();
			restoreEditor();
			this.showStatus("Share cancelled");
		};

		try {
			const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve) => {
				proc = spawn(programPath("gh"), ["gist", "create", "--public=false", tmpFile]);
				let stdout = "";
				let stderr = "";
				proc.stdout?.on("data", (data) => {
					stdout += data.toString();
				});
				proc.stderr?.on("data", (data) => {
					stderr += data.toString();
				});
				proc.once("error", (error) => resolve({ stdout, stderr: error.message, code: null }));
				proc.on("close", (code) => resolve({ stdout, stderr, code }));
			});

			if (loader.signal.aborted) return;

			restoreEditor();

			if (result.code !== 0) {
				const errorMsg = result.stderr?.trim() || "Unknown error";
				this.showError(`Failed to create gist: ${errorMsg}`);
				return;
			}

			// Extract gist ID from the URL returned by gh
			// gh returns something like: https://gist.github.com/username/GIST_ID
			const gistUrl = result.stdout?.trim();
			const gistId = gistUrl?.split("/").pop();
			if (!gistId) {
				this.showError("Failed to parse gist ID from gh output");
				return;
			}

			// Create the preview URL
			const previewUrl = getShareViewerUrl(gistId);
			this.showStatus(`Share URL: ${previewUrl}\nGist: ${gistUrl}`);
		} catch (error: unknown) {
			if (!loader.signal.aborted) {
				restoreEditor();
				this.showError(`Failed to create gist: ${error instanceof Error ? error.message : "Unknown error"}`);
			}
		} finally {
			restoreEditor();
		}
	}

	private async handleCopyCommand(): Promise<void> {
		const text = lastAssistantText(this.store.transcript());
		if (!text) {
			this.showError("No agent messages to copy yet.");
			return;
		}

		try {
			await copyToClipboard(text);
			this.showStatus("Copied last agent message to clipboard");
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async handleNameCommand(text: string): Promise<void> {
		const name = text.replace(/^\/name\s*/, "").trim();
		if (!name) {
			const currentName = this.store.state.name;
			if (currentName) {
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(new Text(theme.fg("dim", `Session name: ${currentName}`), 1, 0));
			} else {
				this.showWarning("Usage: /name <name>");
			}
			this.ui.requestRender();
			return;
		}

		await this.clientConnected.promise;
		await this.sessions.rename(name);
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("dim", `Session name set: ${name}`), 1, 0));
		this.ui.requestRender();
	}

	private async handleFastCommand(text: string): Promise<void> {
		const argument = text.slice("/fast".length).trim();
		if (argument !== "" && argument !== "on" && argument !== "off") {
			this.showWarning("Usage: /fast [on|off]");
			return;
		}
		await this.clientConnected.promise;
		const wasEnabled = this.store.state.fastMode;
		const enabled = argument === "" ? !wasEnabled : argument === "on";
		try {
			await this.store.client.intent("set_fast_mode", { enabled });
		} catch (error: unknown) {
			this.showWarning(error instanceof Error ? error.message : String(error));
			return;
		}
		const message = describeFastModeChange({ requested: enabled, wasEnabled, enabled });
		if (enabled) this.showWarning(message);
		else this.showStatus(message);
	}

	/** `/session`: where the conversation's log lives, its messages from the client fold, and its usage from the live lane. */
	private async handleSessionCommand(): Promise<void> {
		await this.clientConnected.promise;
		const conversation = await this.sessions.info();
		const stats = messageStats(this.store.state);
		const usage = this.store.value("usage");
		const tokens =
			usage?.kind === "usage" ? usage.tokens : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const cost = usage?.kind === "usage" ? usage.cost : 0;
		const sessionName = this.store.state.name;

		let info = `${theme.bold("Session Info")}\n\n`;
		if (sessionName) {
			info += `${theme.fg("dim", "Name:")} ${sessionName}\n`;
		}
		info += `${theme.fg("dim", "Store:")} ${conversation.persisted ? conversation.sessionDir : "In-memory"}\n`;
		info += `${theme.fg("dim", "ID:")} ${conversation.id}\n\n`;
		info += `${theme.bold("Messages")}\n`;
		info += `${theme.fg("dim", "User:")} ${stats.user}\n`;
		info += `${theme.fg("dim", "Assistant:")} ${stats.assistant}\n`;
		info += `${theme.fg("dim", "Tool Calls:")} ${stats.toolCalls}\n`;
		info += `${theme.fg("dim", "Tool Results:")} ${stats.toolResults}\n`;
		info += `${theme.fg("dim", "Total:")} ${stats.total}\n\n`;
		info += `${theme.bold("Tokens")}\n`;
		info += `${theme.fg("dim", "Input:")} ${tokens.input.toLocaleString()}\n`;
		info += `${theme.fg("dim", "Output:")} ${tokens.output.toLocaleString()}\n`;
		if (tokens.cacheRead > 0) {
			info += `${theme.fg("dim", "Cache Read:")} ${tokens.cacheRead.toLocaleString()}\n`;
		}
		if (tokens.cacheWrite > 0) {
			info += `${theme.fg("dim", "Cache Write:")} ${tokens.cacheWrite.toLocaleString()}\n`;
		}
		info += `${theme.fg("dim", "Total:")} ${tokens.total.toLocaleString()}\n`;

		if (cost > 0) {
			info += `\n${theme.bold("Cost")}\n`;
			info += `${theme.fg("dim", "Total:")} ${cost.toFixed(4)}`;
		}

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0));
		this.ui.requestRender();
	}

	private formatSubscriptionUsageError(error: SubscriptionUsageError): string {
		switch (error.code) {
			case "unauthorized":
				return "Authentication failed. Run /login to reconnect this subscription.";
			case "rate_limited":
				return "Usage status is rate limited. Try again later.";
			case "timeout":
				return "Usage status request timed out.";
			case "malformed_response":
				return "Usage status returned an unsupported response.";
			case "unavailable":
				return "Usage status is temporarily unavailable.";
		}
	}

	private formatSubscriptionPlan(plan: string): string {
		return plan
			.split(/[_-]+/)
			.filter(Boolean)
			.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
			.join(" ");
	}

	private formatRemainingPercent(usedPercent: number): string {
		const remaining = Math.max(0, 100 - usedPercent);
		return Number.isInteger(remaining) ? remaining.toFixed(0) : remaining.toFixed(1);
	}

	private async handleUsageCommand(): Promise<void> {
		await this.clientConnected.promise;
		const client = this.store.client;
		let report: QueryResult<"subscription_usage">;
		let providers: readonly AuthProvider[];
		try {
			[report, { providers }] = await Promise.all([
				client.query("subscription_usage"),
				client.query("auth.providers"),
			]);
		} catch (error: unknown) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		if (report.status === "no_subscription") {
			this.showStatus("No subscription login is configured. Use /login to connect a supported provider.");
			return;
		}
		if (report.status === "unsupported") {
			this.showStatus("Stored subscription credentials do not expose quota usage in Volt.");
			return;
		}

		const sections: string[] = [];
		for (const provider of report.providers) {
			const providerName =
				providers.find((candidate) => candidate.id === provider.providerId)?.name ?? provider.providerId;
			if (provider.result.status === "error") {
				sections.push(
					`${theme.bold(providerName)}\n  ${theme.fg("warning", this.formatSubscriptionUsageError(provider.result.error))}`,
				);
				continue;
			}

			const snapshot = provider.result.snapshot;
			const heading = snapshot.plan
				? `${providerName} · ${this.formatSubscriptionPlan(snapshot.plan)}`
				: providerName;
			const lines = snapshot.limits.map((limit) => {
				let line = `${theme.fg("dim", `${limit.label}:`)} ${this.formatRemainingPercent(limit.usedPercent)}% remaining`;
				if (limit.resetsAt !== undefined) {
					line += ` · resets ${new Date(limit.resetsAt).toLocaleString()}`;
				}
				if (limit.limitReached) {
					line += ` · ${theme.fg("warning", "limit reached")}`;
				}
				return `  ${line}`;
			});
			sections.push(`${theme.bold(heading)}\n${lines.join("\n")}`);
		}

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(`${theme.bold("Subscription Usage")}\n\n${sections.join("\n\n")}`, 1, 0));
		this.ui.requestRender();
	}

	private async handleLspCommand(args?: string): Promise<void> {
		const formatIdle = (idleMs: number): string => {
			const seconds = Math.floor(idleMs / 1000);
			if (seconds < 60) return `${seconds}s`;
			return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
		};
		const disabled = "LSP is disabled. Run with --lsp or set lsp.enabled=true in settings.";

		await this.clientConnected.promise;
		const client = this.store.client;
		let info: string;
		let status: QueryResult<"lsp.status">;
		try {
			status = await client.query("lsp.status");
		} catch (error) {
			this.showError(`Could not read LSP status: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		if (args === "restart") {
			if (status.enabled) {
				const count = (await client.intent("lsp.restart")).result?.stopped ?? 0;
				info = `Stopped ${count} language server${count === 1 ? "" : "s"}. Servers respawn on next use.\nThis includes servers shared with subagents.`;
			} else {
				info = disabled;
			}
		} else if (args === "trace" || args?.startsWith("trace ")) {
			if (!status.enabled) {
				info = disabled;
			} else {
				const traceArg = args === "trace" ? undefined : args.slice(6).trim();
				await this.closeLspTrace();
				if (traceArg === "off") {
					info = "LSP tracing disabled.";
				} else {
					let tracePath: string;
					if (traceArg && traceArg.length > 0) {
						tracePath = traceArg;
					} else {
						const scratchDirectory = this.createScratchDirectory("volt-lsp-trace-");
						this.lspTraceScratchDirectory = scratchDirectory;
						tracePath = path.join(scratchDirectory, "trace.log");
					}
					try {
						const traceFile = (await client.intent("lsp.set_trace", { path: tracePath })).result?.traceFile;
						this.lspTracing = true;
						info = `LSP tracing enabled: ${traceFile ?? tracePath}\nUse /lsp trace off to disable.`;
					} catch (error) {
						if (this.lspTraceScratchDirectory) {
							this.removeScratchDirectory(this.lspTraceScratchDirectory);
						}
						info = `Failed to enable LSP tracing: ${error instanceof Error ? error.message : String(error)}`;
					}
				}
			}
		} else {
			info = `${theme.bold("LSP Health")}\n${theme.fg("muted", "Workspace:")} ${status.workspaceRoot ?? "unknown"}\n`;
			info += `${theme.fg("muted", "Snapshot only; no server starts or installs. /lsp restart · /lsp trace [path|off]")}\n`;
			info += `${theme.fg("muted", "Ready means transport initialized; build settings/indexing are not verified.")}\n`;
			if (!status.enabled) {
				info += `${theme.fg("warning", "LSP is disabled. Enable with --lsp or lsp.enabled=true.")}\n`;
			}
			if (status.servers.length === 0) info += "No configured language servers.\n";
			for (const server of status.servers) {
				const state = server.state ?? (server.alive ? "starting" : server.lastError ? "failed" : "unused");
				const color =
					state === "ready"
						? "success"
						: state === "failed" || state === "blocked"
							? "error"
							: state === "degraded"
								? "warning"
								: "muted";
				info += `\n${theme.bold(server.name)} ${theme.fg(color, state)}`;
				const notStarted = state === "unused" || state === "disabled";
				if (notStarted) {
					info += ` ${theme.fg("muted", "· capabilities unknown; not started")}\n`;
				} else {
					info += ` ${theme.fg("muted", `· version ${server.version ?? server.serverInfo?.version ?? "unknown"} · breaker ${server.breaker ?? "unknown"}`)}\n`;
				}
				if (server.projectContext) info += `${theme.fg("muted", "Project context:")} ${server.projectContext}\n`;
				if (server.coverage) info += `${theme.fg("warning", `Coverage: ${server.coverage}`)}\n`;
				if (notStarted) continue;
				info += `${theme.fg("muted", "Root:")} ${server.root}\n`;
				info += `${theme.fg("muted", "Executable:")} ${server.resolvedExecutable ?? `unresolved: ${server.unresolvedCommand ?? "unknown"}`} (${server.launchSource})\n`;
				if (server.serverInfo) info += `${theme.fg("muted", "Server:")} ${server.serverInfo.name}\n`;
				info += `${theme.fg("muted", "Capabilities:")} ${server.capabilities === undefined ? "unknown" : server.capabilities.length === 0 ? "none advertised" : server.capabilities.join(", ")}\n`;
				info += `${theme.fg("muted", "Activity:")} ${server.operations ?? 0} operations · ${server.failures ?? 0} failures · ${server.attempts} starts · ${server.openDocuments} documents · idle ${formatIdle(server.idleMs)}\n`;
				info += `${theme.fg("muted", "Latency:")} last ${server.lastDurationMs === undefined ? "unknown" : `${Math.round(server.lastDurationMs)}ms`} · total ${Math.round(server.totalDurationMs ?? 0)}ms\n`;
				if (server.lastSuccess || server.lastFailure)
					info += `${theme.fg("muted", "Last success:")} ${server.lastSuccess ?? "none"} · last failure: ${server.lastFailure ?? "none"}\n`;
				if (server.lastError) info += `${theme.fg("error", `Startup: ${server.lastError}`)}\n`;
				if (server.startupStderr) info += `${theme.fg("muted", `Stderr: ${server.startupStderr}`)}\n`;
				if (server.requestError) info += `${theme.fg("warning", `Request: ${server.requestError}`)}\n`;
			}
			if (status.traceFile) info += `\n${theme.fg("muted", "Trace:")} ${status.traceFile}\n`;
		}

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0));
		this.ui.requestRender();
	}

	private async handleMcpCommand(args?: string): Promise<void> {
		await this.clientConnected.promise;
		const client = this.store.client;
		const showInfo = (info: string): void => {
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new Text(info, 1, 0));
			this.ui.requestRender();
		};
		const heading = theme.bold("MCP Servers");
		// What the report at the start and after /reload says of the MCP files that could not be used.
		const configErrors = async (): Promise<string[]> => {
			const resources = await client.query("resources").catch(() => undefined);
			const messages = (resources?.notices ?? []).map(({ message }) => message);
			return messages.filter((text) => text.startsWith(MCP_JSON_ERROR)).map((text) => theme.fg("error", text));
		};
		const [action, server] = (args ?? "").split(/\s+/, 2);
		let servers: QueryResult<"mcp.servers">["servers"];
		try {
			if ((action === "connect" || action === "refresh") && server) {
				await client.intent(action === "connect" ? "mcp.connect" : "mcp.refresh", { server });
				// The conversation takes the server's tools as it reloads.
				await client.intent("reload").catch((error: unknown) => {
					this.showWarning(
						`Reload to use the server's tools: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			} else if (action === "disconnect" && server) {
				await client.intent("mcp.disconnect", { server });
			}
			servers = (await client.query("mcp.servers")).servers;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			showInfo([heading, theme.fg("error", message), ...(await configErrors())].join("\n\n"));
			return;
		}

		const errors = await configErrors();
		if (servers.length === 0) {
			showInfo(
				errors.length > 0
					? [heading, ...errors].join("\n\n")
					: "MCP is not configured. Add servers to ~/.volt/agent/mcp.json, .mcp.json, or .volt/mcp.json.",
			);
			return;
		}
		let info = `${heading}\n`;
		for (const entry of servers) {
			const statusColor =
				entry.status === "ready" || entry.status === "connected"
					? "success"
					: entry.status === "error" || entry.status === "needs_auth"
						? "error"
						: "muted";
			info += `\n${theme.bold(entry.displayName)} ${theme.fg("dim", `(${entry.id})`)} ${theme.fg(statusColor, entry.status)}\n`;
			info += `${theme.fg("dim", "Source:")} ${entry.sourceLabel} (${entry.sourceScope})\n`;
			info += `${theme.fg("dim", "Transport:")} ${entry.transport} ${theme.fg("dim", "Lifecycle:")} ${entry.lifecycle}\n`;
			info += `${theme.fg("dim", "Tools:")} ${entry.toolCounts.enabled ?? entry.toolCounts.cached} enabled / ${entry.toolCounts.cached} cached`;
			if (entry.resourceCount !== undefined || entry.promptCount !== undefined) {
				info += ` ${theme.fg("dim", "Resources:")} ${entry.resourceCount ?? 0} ${theme.fg("dim", "Prompts:")} ${entry.promptCount ?? 0}`;
			}
			if (entry.lastError) {
				info += `\n${theme.fg("error", entry.lastError)}`;
			}
			info += "\n";
		}
		info += `\n${theme.fg("dim", "Use /mcp connect <server>, /mcp refresh <server>, or /mcp disconnect <server>.")}`;
		showInfo([info, ...errors].join("\n\n"));
	}

	private handleChangelogCommand(): void {
		const changelogPath = getChangelogPath();
		const allEntries = parseChangelog(changelogPath);

		const changelogMarkdown =
			allEntries.length > 0
				? allEntries
						.reverse()
						.map((e) => normalizeChangelogLinks(e.content, e))
						.join("\n\n")
				: "No changelog entries found.";

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder());
		this.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", "What's New")), 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Markdown(changelogMarkdown, 1, 1, this.getMarkdownThemeWithSettings()));
		this.chatContainer.addChild(new DynamicBorder());
		this.ui.requestRender();
	}

	/**
	 * Get capitalized display string for an app keybinding action.
	 */
	private getAppKeyDisplay(action: AppKeybinding): string {
		return keyDisplayText(action);
	}

	/**
	 * Get capitalized display string for an editor keybinding action.
	 */
	private getEditorKeyDisplay(action: Keybinding): string {
		return keyDisplayText(action);
	}

	private handleHotkeysCommand(): void {
		// Navigation keybindings
		const cursorUp = this.getEditorKeyDisplay("tui.editor.cursorUp");
		const cursorDown = this.getEditorKeyDisplay("tui.editor.cursorDown");
		const cursorLeft = this.getEditorKeyDisplay("tui.editor.cursorLeft");
		const cursorRight = this.getEditorKeyDisplay("tui.editor.cursorRight");
		const cursorWordLeft = this.getEditorKeyDisplay("tui.editor.cursorWordLeft");
		const cursorWordRight = this.getEditorKeyDisplay("tui.editor.cursorWordRight");
		const cursorLineStart = this.getEditorKeyDisplay("tui.editor.cursorLineStart");
		const cursorLineEnd = this.getEditorKeyDisplay("tui.editor.cursorLineEnd");
		const jumpForward = this.getEditorKeyDisplay("tui.editor.jumpForward");
		const jumpBackward = this.getEditorKeyDisplay("tui.editor.jumpBackward");
		const pageUp = this.getEditorKeyDisplay("tui.editor.pageUp");
		const pageDown = this.getEditorKeyDisplay("tui.editor.pageDown");

		// Editing keybindings
		const submit = this.getEditorKeyDisplay("tui.input.submit");
		const newLine = this.getEditorKeyDisplay("tui.input.newLine");
		const deleteWordBackward = this.getEditorKeyDisplay("tui.editor.deleteWordBackward");
		const deleteWordForward = this.getEditorKeyDisplay("tui.editor.deleteWordForward");
		const deleteToLineStart = this.getEditorKeyDisplay("tui.editor.deleteToLineStart");
		const deleteToLineEnd = this.getEditorKeyDisplay("tui.editor.deleteToLineEnd");
		const yank = this.getEditorKeyDisplay("tui.editor.yank");
		const yankPop = this.getEditorKeyDisplay("tui.editor.yankPop");
		const undo = this.getEditorKeyDisplay("tui.editor.undo");
		const tab = this.getEditorKeyDisplay("tui.input.tab");

		// App keybindings
		const interrupt = this.getAppKeyDisplay("app.interrupt");
		const clear = this.getAppKeyDisplay("app.clear");
		const exit = this.getAppKeyDisplay("app.exit");
		const debug = this.getAppKeyDisplay("app.debug");
		const suspend = this.getAppKeyDisplay("app.suspend");
		const toggleAgentMode = this.getAppKeyDisplay("app.mode.toggle");
		const togglePlanPane = this.getAppKeyDisplay("app.plan.togglePane");
		const cycleThinkingLevel = this.getAppKeyDisplay("app.thinking.cycle");
		const cycleModelForward = this.getAppKeyDisplay("app.model.cycleForward");
		const selectModel = this.getAppKeyDisplay("app.model.select");
		const expandTools = this.getAppKeyDisplay("app.tools.expand");
		const toggleThinking = this.getAppKeyDisplay("app.thinking.toggle");
		const expandTurns = this.getAppKeyDisplay("app.turns.expand");
		const externalEditor = this.getAppKeyDisplay("app.editor.external");
		const cycleModelBackward = this.getAppKeyDisplay("app.model.cycleBackward");
		const followUp = this.getAppKeyDisplay("app.message.followUp");
		const dequeue = this.getAppKeyDisplay("app.message.dequeue");
		const pasteImage = this.getAppKeyDisplay("app.clipboard.pasteImage");
		const inspectImages = this.getAppKeyDisplay("app.images.inspect");
		const pickSubagent = this.getAppKeyDisplay("app.work.subagents");
		const nextWorkTab = this.getAppKeyDisplay("app.work.tab.next");
		const openWork = this.getAppKeyDisplay("app.work.open");
		const cancelWorkTab = this.getAppKeyDisplay("app.work.tab.cancel");
		const showWorkTabDetail = this.getAppKeyDisplay("app.work.tab.detail");
		const followWorkTab = this.getAppKeyDisplay("app.work.tab.follow");
		const focusPanels = this.getEditorKeyDisplay("tui.focus.next");

		const sections: HotkeySection[] = [
			{
				title: "Essential workflow",
				entries: [
					{ key: submit, action: "Send message / steer active turn" },
					{ key: interrupt, action: "Stop current response or tool" },
					{ key: followUp, action: "Queue follow-up message" },
					{ key: dequeue, action: "Restore queued messages" },
					{ key: expandTools, action: "Toggle tool output expansion" },
					{ key: selectModel, action: "Open model selector" },
					{ key: toggleAgentMode, action: "Toggle Build / Plan mode" },
					{ key: togglePlanPane, action: "Switch conversation / plan pane focus" },
					{ key: cycleThinkingLevel, action: "Cycle thinking level" },
					{ key: pickSubagent, action: "Toggle live subagent picker in fullscreen" },
					{ key: nextWorkTab, action: "Next work tab in fullscreen: Main, subagents, jobs" },
					{ key: openWork, action: "Inspect work: jobs, subagents, reviews" },
				],
			},
			{
				title: "Navigation",
				entries: [
					{ key: `${cursorUp} / ${cursorDown}`, action: "Move vertically / browse history" },
					{ key: `${cursorLeft} / ${cursorRight}`, action: "Move horizontally" },
					{ key: cursorWordLeft, action: "Move one word left" },
					{ key: cursorWordRight, action: "Move one word right" },
					{ key: cursorLineStart, action: "Start of line" },
					{ key: cursorLineEnd, action: "End of line" },
					{ key: jumpForward, action: "Jump forward to character" },
					{ key: jumpBackward, action: "Jump backward to character" },
					{ key: `${pageUp} / ${pageDown}`, action: "Scroll by page" },
				],
			},
			{
				title: "Editing",
				entries: [
					{ key: submit, action: "Send message" },
					{
						key: newLine,
						action: `New line${process.platform === "win32" ? " (Ctrl+Enter on Windows Terminal)" : ""}`,
					},
					{ key: deleteWordBackward, action: "Delete word backwards" },
					{ key: deleteWordForward, action: "Delete word forwards" },
					{ key: deleteToLineStart, action: "Delete to start of line" },
					{ key: deleteToLineEnd, action: "Delete to end of line" },
					{ key: yank, action: "Paste the most-recently-deleted text" },
					{ key: yankPop, action: "Cycle through deleted text after pasting" },
					{ key: undo, action: "Undo" },
				],
			},
			{
				title: "Application",
				entries: [
					{ key: tab, action: "Path completion / accept autocomplete" },
					{ key: interrupt, action: "Cancel autocomplete / abort streaming" },
					{ key: clear, action: "Clear editor / exit; confirm when work is active" },
					{ key: exit, action: "Exit (empty editor); confirm when work is active" },
					{ key: `${debug} / /debug`, action: "Capture diagnostics without interrupting work" },
					{ key: suspend, action: "Suspend to background" },
					{ key: toggleAgentMode, action: "Toggle Build / Plan mode" },
					{ key: togglePlanPane, action: "Switch conversation / plan pane focus" },
					{ key: cycleThinkingLevel, action: "Cycle thinking level" },
					{ key: `${cycleModelForward} / ${cycleModelBackward}`, action: "Cycle models" },
					{ key: selectModel, action: "Open model selector" },
					{ key: expandTools, action: "Toggle tool output expansion" },
					{ key: toggleThinking, action: "Toggle thinking block visibility" },
					{ key: expandTurns, action: "Expand or collapse finished turns (fullscreen, /transcript)" },
					{ key: externalEditor, action: "Edit message in external editor" },
					{ key: followUp, action: "Queue follow-up message" },
					{ key: dequeue, action: "Restore queued messages" },
					{ key: pasteImage, action: "Paste image from clipboard" },
					{ key: inspectImages, action: "Inspect images in high quality" },
					{ key: `${openWork} / /work`, action: "Inspect work without interrupting it" },
					{ key: cancelWorkTab, action: "In a work tab: cancel its work, after confirmation" },
					{ key: showWorkTabDetail, action: "In a work tab: show its details in the work inspector" },
					{ key: followWorkTab, action: "In a work tab: pause or follow the latest text" },
					{ key: "Click agent count", action: "Scroll the picker and click a row to view its transcript" },
					{ key: `${focusPanels} (empty editor)`, action: "Focus extension panel actions" },
					{ key: "/", action: "Slash commands" },
					{ key: "!", action: "Run bash command" },
					{ key: "!!", action: "Run bash command (excluded from context)" },
				],
			},
		];

		const shortcuts = this.extensionShortcuts.entries().filter((entry) => entry.keys.length > 0);
		if (shortcuts.length > 0) {
			sections.push({
				title: "Extensions",
				entries: shortcuts.map((entry) => ({
					key: entry.keys.map((key) => formatKeyText(key, { capitalize: true })).join(" / "),
					action: entry.description,
				})),
			});
		}

		this.showSelector((done) => {
			const hotkeys = new HotkeysComponent(
				sections,
				() => this.ui.terminal.rows,
				() => {
					done();
					this.ui.requestRender();
				},
				() => this.ui.requestRender(),
			);
			return { component: hotkeys, focus: hotkeys };
		});
	}

	/**
	 * `/discard-stuck`: discard, once the user confirms, the message the host
	 * lost while sending it, which holds later input back. It is not sent
	 * again; queued messages behind it then run in order.
	 */
	private async handleDiscardStuckCommand(): Promise<void> {
		await this.clientConnected.promise;
		const stuck = this.input.stuckInput();
		if (stuck === undefined) {
			this.showStatus("No message is stuck");
			return;
		}
		const confirmed = await this.showExtensionConfirm(
			"Discard stuck message",
			`${stuck.preview}\n\nThe host stopped while sending this message; it may or may not have reached the agent. Discard it without sending it again?`,
		);
		if (!confirmed) {
			this.showStatus("Discard cancelled");
			return;
		}
		try {
			const next = await this.input.discardStuck(stuck.clientMessageId);
			this.showStatus(
				next === undefined
					? "Discarded the stuck message"
					: "Discarded the stuck message; another one is stuck: run /discard-stuck again",
			);
		} catch (error: unknown) {
			this.showError(`Failed to discard the stuck message: ${errorText(error)}`);
		}
	}

	/** `/clear` and the new-session key: a running turn and an active goal stop, then the client moves to a new session. */
	private async handleClearCommand(): Promise<void> {
		await this.clientConnected.promise;
		if (this.store.phase?.operation === "turn" || this.input.goalActive()) {
			// Stop the turn before the move, so it is persisted as it stopped, and the goal, which would go on unseen.
			await this.store.client.intent("abort");
		}
		// The editor keeps the keyboard, as while rendering waits for a move: what is typed meanwhile waits in it.
		const loaded = this.showLoadingScreen("Starting a new session", this.editor);
		try {
			if (!(await this.sessions.newSession()).moved) return;
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new Text(`${theme.fg("accent", "✓ New session started")}`, 1, 1));
			this.ui.requestRender();
		} catch (error: unknown) {
			this.showError(`Failed to create session: ${errorText(error)}`);
		} finally {
			await loaded();
		}
	}

	private async handleDebugCommand(): Promise<void> {
		this.quitConfirmation = undefined;
		this.lastSigintTime = 0;
		await this.clientConnected.promise;
		const conversation = this.store.conversation;
		const canNotify = () => this.isInitialized && !this.isShuttingDown && this.store.conversation === conversation;
		try {
			const debugLogPath = (await this.store.client.query("debug_report")).path;
			if (!canNotify()) return;
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(
				new Text(`${theme.fg("accent", "✓ Tool progress captured")}\n${theme.fg("muted", debugLogPath)}`, 1, 1),
			);
			this.ui.requestRender();
		} catch (error) {
			if (canNotify()) {
				this.showError(`Failed to write debug log: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	private handleArminSaysHi(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new ArminComponent(this.ui));
		this.ui.requestRender();
	}

	private handleVoltAnnouncement(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new VoltAnnouncementComponent());
		this.ui.requestRender();
	}

	private handleDaxnuts(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DaxnutsComponent(this.ui));
		this.ui.requestRender();
	}

	private checkDaxnutsEasterEgg(model: { provider: string; id: string }): void {
		if (model.provider === "opencode" && model.id.toLowerCase().includes("kimi-k2.5")) {
			this.handleDaxnuts();
		}
	}

	/**
	 * The completions the conversation's review intent offers for `field` that start with `prefix`: the workspace's
	 * base branches (`base`), recent commits (`ref`), and its current branch's pull request (`number`, `url`), as the
	 * host reads them.
	 */
	private async reviewCompletions(field: string, prefix = ""): Promise<readonly IntentOption[]> {
		try {
			return (await this.store.client.query("intent_completions", { intent: "review", field, prefix })).completions;
		} catch {
			return [];
		}
	}

	/**
	 * The review engines the host offers. Completing as the user types asks often, so a read is kept a few seconds;
	 * a host that cannot say offers none.
	 */
	private loadReviewEngines(fresh = false): Promise<RpcReviewEngine[]> {
		const client = this.store.client;
		const kept = this.reviewEnginesRead;
		if (!fresh && kept !== undefined && kept.client === client && Date.now() - kept.at < 5_000) return kept.engines;
		const engines = client
			.query("review.engines", {})
			.then((result) => result.engines)
			.catch((): RpcReviewEngine[] => []);
		this.reviewEnginesRead = { client, at: Date.now(), engines };
		return engines;
	}

	/**
	 * `command` for the line `text`: the engines offered after `--engine`, and, when the line names an engine (or
	 * the `reviewEngine` setting does, for a line that does not), that engine's own flags. An engine named on the line
	 * that the host does not offer is an error naming the ones it does; one the setting names is a warning, and the
	 * review runs on the standard engine.
	 */
	private reviewEngineCommand(
		command: IntentCommand,
		engines: readonly RpcReviewEngine[],
		text: string,
		defaultWord?: string,
	): {
		command: IntentCommand;
		engine?: RpcReviewEngine | typeof STANDARD_ENGINE_WORD;
		/** The engine came from the setting, not from the line. */
		viaSetting?: true;
		error?: string;
		warning?: string;
	} {
		const offered = withReviewEngines(command, engines);
		const named = intentCommandFlagValue(text, "engine");
		const word = named ?? defaultWord;
		if (word === undefined) return { command: offered };
		const engine = findReviewEngine(word, engines);
		const available = `Available: ${reviewEngineWords(engines).join(", ")}.`;
		if (engine === undefined) {
			return named === undefined
				? {
						command: offered,
						warning: `The reviewEngine setting names "${word}", which this host does not offer. ${available} Reviewing with the standard engine.`,
					}
				: { command: offered, error: `Unknown review engine "${word}". ${available}` };
		}
		return {
			command: engine === STANDARD_ENGINE_WORD ? offered : withReviewEngine(offered, engine),
			engine,
			...(named === undefined ? { viaSetting: true as const } : {}),
		};
	}

	/**
	 * `/review`'s command, read from the grammar the conversation's review intent declares in its input schema;
	 * undefined when the host declares none. Throws when the declaration does not fit its schema.
	 */
	private readReviewCommand(): IntentCommand | undefined {
		const descriptor = this.input.catalog.intents.find((intent) => intent.name === "review");
		if (!descriptor) return undefined;
		return readCommandHints(descriptor.input, {
			name: "review",
			localKeywords: [{ word: "tools", description: "Choose the auxiliary tools reviews may use" }],
		});
	}

	/** {@link readReviewCommand}, showing why when `/review` cannot read its arguments here. */
	private async loadReviewCommand(): Promise<IntentCommand | undefined> {
		try {
			let command = this.readReviewCommand();
			// The catalog is empty for a moment after the client moved to another conversation.
			if (command === undefined && (await this.input.load().catch(() => false))) command = this.readReviewCommand();
			if (command === undefined) {
				this.showError("This host does not describe how /review reads its arguments, so /review cannot run here.");
			}
			return command;
		} catch (error) {
			this.showError(`This host describes /review wrongly: ${errorText(error)}`);
			return undefined;
		}
	}

	/** Show `message` in the status area while `wait` runs, leaving the transcript's last status line in place. */
	private async showingReviewWait<T>(message: string, wait: () => Promise<T>): Promise<T> {
		const loader = new Loader(
			this.ui,
			(spinner) => theme.fg("accent", spinner),
			(text) => theme.fg("muted", text),
			message,
		);
		this.statusContainer.addChild(loader);
		this.ui.requestRender();
		try {
			return await wait();
		} finally {
			loader.stop();
			this.statusContainer.removeChild(loader);
			this.ui.requestRender();
		}
	}

	/** What to review, as the review intent's input: the pickers of the no-argument launcher. */
	private async promptForReviewTarget(): Promise<IntentCommandInput | undefined> {
		const branchLabel = "Against base branch";
		const branchUncommittedLabel = "Against base branch, with uncommitted changes";
		const uncommittedLabel = "Uncommitted changes";
		const prLabel = "Pull request";
		const commitLabel = "Specific commit";
		// The current branch's pull request, pinned by its URL as the picker shows it.
		const [currentPullRequest] = await this.showingReviewWait("Looking for this branch's pull request...", () =>
			this.reviewCompletions("url"),
		);
		const currentPullRequestLabel = currentPullRequest
			? `Current PR ${sanitizeText(currentPullRequest.label ?? currentPullRequest.value)}`
			: undefined;
		const choice = await this.showExtensionSelector("Review what?", [
			...(currentPullRequestLabel ? [currentPullRequestLabel] : []),
			branchLabel,
			branchUncommittedLabel,
			uncommittedLabel,
			prLabel,
			commitLabel,
		]);
		if (choice === undefined) {
			return undefined;
		}
		if (choice === currentPullRequestLabel && currentPullRequest) {
			return { target: "pr", url: currentPullRequest.value };
		}
		if (choice === branchLabel || choice === branchUncommittedLabel) {
			const base = await this.promptForReviewBaseBranch();
			if (!base) {
				return undefined;
			}
			return { target: choice === branchLabel ? "branch" : "branch_uncommitted", base };
		}
		if (choice === uncommittedLabel) {
			return { target: "uncommitted" };
		}
		if (choice === prLabel) {
			const number = await this.showExtensionInput("PR number (empty for current branch's PR)", "123");
			if (number === undefined) {
				return undefined;
			}
			return number.trim() ? { target: "pr", number: number.trim() } : { target: "pr" };
		}
		// Commit: the SHA is picked from the recent-commit list in handleReviewCommand.
		return { target: "commit" };
	}

	/**
	 * The review's options in one form of `fields`: the review's input, read by the grammar's declaration, and every
	 * value the form answered. Undefined when it is cancelled.
	 */
	private async promptForReviewOptions(
		command: IntentCommand,
		fields: UiNodeFormField[],
	): Promise<{ input: IntentCommandInput; values: Readonly<Record<string, IntentCommandValue>> } | undefined> {
		const response = await this.showHostRequestDialog(
			{
				kind: "form",
				title: "Review options (Enter starts the review)",
				fields,
			},
			{},
		);
		if (response === undefined || !("values" in response)) return undefined;
		return { input: intentCommandFormInput(command, response.values), values: response.values };
	}

	/**
	 * The built-in review's model fields for the launcher form: the review model and the verifier model, each
	 * starting at its setting and offering every model the host has. Undefined when the host cannot say.
	 */
	private async reviewModelFields(): Promise<{ current: ReviewModels; fields: UiNodeFormField[] } | undefined> {
		const client = this.store.client;
		let settings: QueryResult<"settings">;
		let models: readonly RpcCatalogModel[];
		try {
			[settings, { models }] = await Promise.all([client.query("settings"), client.query("models")]);
		} catch {
			return undefined;
		}
		const current: ReviewModels = {
			reviewModel: settings.reviewModel ?? null,
			reviewVerifierModel: settings.reviewVerifierModel ?? null,
		};
		const options = (fallback: { value: string; label: string }, selected: string | null) =>
			modelFieldOptions(models, selected === null ? [] : [selected], (value) => `${value} (unavailable)`, fallback);
		return {
			current,
			fields: [
				{
					kind: "enum",
					id: "reviewModel",
					label: "Review model",
					description: "The model that looks for findings. Saved as the reviewModel setting.",
					options: options({ value: SESSION_MODEL_OPTION, label: "Session model" }, current.reviewModel),
					value: current.reviewModel ?? SESSION_MODEL_OPTION,
				},
				{
					kind: "enum",
					id: "reviewVerifierModel",
					label: "Verifier model",
					description: "The model that checks each finding. Saved as the reviewVerifierModel setting.",
					options: options(
						{ value: REVIEW_MODEL_OPTION, label: "Same as the review model" },
						current.reviewVerifierModel,
					),
					value: current.reviewVerifierModel ?? REVIEW_MODEL_OPTION,
				},
			],
		};
	}

	/**
	 * `fields` with the options `engine` marks as models listing the host's models, which are read only for such an
	 * engine. The options stay text when the host cannot say.
	 */
	private async withEngineModels(fields: UiNodeFormField[], engine: RpcReviewEngine): Promise<UiNodeFormField[]> {
		const marked = Object.values(engine.parameters?.properties ?? {}).some(
			(setting) => "format" in setting && setting.format === "model",
		);
		if (!marked) return fields;
		try {
			return reviewEngineModelFields(fields, engine, (await this.store.client.query("models")).models);
		} catch {
			return fields;
		}
	}

	/**
	 * Save the review models the launcher form changed from `current` through the host. Resolves what it saved, for the
	 * status line (empty when nothing changed), or undefined when the host refused, which shows.
	 */
	private async saveReviewModels(
		current: ReviewModels,
		values: Readonly<Record<string, IntentCommandValue>>,
	): Promise<string | undefined> {
		const picked = (id: string, fallback: string): string | null | undefined => {
			const value = values[id];
			if (typeof value !== "string") return undefined;
			return value === fallback ? null : value;
		};
		const reviewModel = picked("reviewModel", SESSION_MODEL_OPTION);
		const reviewVerifierModel = picked("reviewVerifierModel", REVIEW_MODEL_OPTION);
		const changes: HostSettingsValues = {
			...(reviewModel !== undefined && reviewModel !== current.reviewModel ? { reviewModel } : {}),
			...(reviewVerifierModel !== undefined && reviewVerifierModel !== current.reviewVerifierModel
				? { reviewVerifierModel }
				: {}),
		};
		if (Object.keys(changes).length === 0) return "";
		try {
			await this.store.client.intent("set_settings", changes);
		} catch (error) {
			this.showError(`The review models could not be saved: ${errorText(error)}`);
			return undefined;
		}
		return [
			...(changes.reviewModel === undefined ? [] : [`review model ${changes.reviewModel ?? "session model"}`]),
			...(changes.reviewVerifierModel === undefined
				? []
				: [`verifier model ${changes.reviewVerifierModel ?? "same as the review model"}`]),
		].join(", ");
	}

	/** Show logical local/upstream base branches and return the selected target. */
	private async promptForReviewBaseBranch(): Promise<string | undefined> {
		const branches = await this.reviewCompletions("base");
		if (branches.length === 0) {
			this.showError("No branches to review against.");
			return undefined;
		}
		const labels = branches.map((branch) => sanitizeText(branch.value));
		const choice = await this.showExtensionSelector("Select base branch", labels);
		return choice === undefined ? undefined : branches[labels.indexOf(choice)]?.value;
	}

	/** Show a recent-commit picker and return the selected SHA. */
	private async promptForReviewCommit(): Promise<string | undefined> {
		const commits = await this.reviewCompletions("ref");
		if (commits.length === 0) {
			this.showError("No commits to review.");
			return undefined;
		}
		const labels = commits.map((commit) =>
			sanitizeText(
				commit.label === undefined
					? commit.value
					: `${commit.value} ${commit.label}${commit.description === undefined ? "" : ` (${commit.description})`}`,
			),
		);
		const choice = await this.showExtensionSelector("Review which commit?", labels);
		if (choice === undefined) {
			return undefined;
		}
		return commits[labels.indexOf(choice)]?.value;
	}

	/**
	 * The auxiliary tools the TUI's reviews may use besides their snapshot
	 * tools (the `reviewTools` setting), of those the host marks as reviewable;
	 * a warning names the others.
	 */
	private async getReviewToolsForRun(): Promise<string[]> {
		const configuredTools = this.settingsManager.getReviewTools() ?? [];
		if (configuredTools.length === 0) return [];
		const { tools } = await this.store.client.query("tools");
		const reviewable = new Set(tools.filter((tool) => tool.reviewable).map((tool) => tool.name));
		const omitted = configuredTools.filter((name) => !reviewable.has(name));
		if (omitted.length > 0) {
			this.showWarning(
				`Not available to reviews, left out: ${omitted.map((name) => sanitizeText(name)).join(", ")}`,
			);
		}
		return configuredTools.filter((name) => reviewable.has(name));
	}

	private async showReviewToolsSelector(options: ReviewToolSelectorOption[]): Promise<string[] | undefined> {
		return new Promise((resolve) => {
			const previousView = this.activeView;
			const previousFocus = this.ui.getFocusedComponent();
			const restoreView = () => this.activateView(previousView, previousFocus ?? this.editor);

			const selector = new ReviewToolsSelectorComponent(
				options,
				(toolNames) => {
					restoreView();
					resolve(toolNames);
				},
				() => {
					restoreView();
					resolve(undefined);
				},
			);

			this.activateView(this.createDedicatedView(selector), selector);
		});
	}

	private async configureReviewTools(): Promise<void> {
		let tools: QueryResult<"tools">["tools"];
		try {
			tools = (await this.store.client.query("tools")).tools.filter((tool) => tool.reviewable);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		if (tools.length === 0) {
			this.showError("No auxiliary tools are available to configure for review. Snapshot tools remain enabled.");
			return;
		}

		const selectedTools = new Set(this.settingsManager.getReviewTools() ?? []);
		const options = tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			source: tool.source,
			active: tool.active,
			selected: selectedTools.has(tool.name),
		}));

		const selected = await this.showReviewToolsSelector(options);
		if (selected === undefined) {
			this.showStatus("Review tool selection cancelled");
			return;
		}
		this.settingsManager.setReviewTools(selected);
		this.showStatus(
			selected.length > 0
				? `Auxiliary review tools saved: ${selected.join(", ")}`
				: "Auxiliary review tools disabled; immutable snapshot tools remain active.",
		);
	}

	private async handleReviewCommand(argsText: string): Promise<void> {
		await this.clientConnected.promise;
		const operation = this.store.phase?.operation ?? null;
		if (operation !== null) {
			this.showWarning("Wait for the current response to finish before starting a review.");
			return;
		}

		const baseCommand = await this.loadReviewCommand();
		if (!baseCommand) return;
		const engines = await this.loadReviewEngines(true);
		const named = this.reviewEngineCommand(baseCommand, engines, argsText, this.settingsManager.getReviewEngine());
		if (named.error !== undefined) {
			this.showError(named.error);
			return;
		}
		if (named.warning !== undefined) this.showWarning(named.warning);
		let command = named.command;
		let engine = named.engine;
		const parsedArgs = parseIntentCommand(command, argsText);
		if (parsedArgs.error !== undefined) {
			this.showError(parsedArgs.error);
			return;
		}
		if (parsedArgs.local === "tools") {
			await this.configureReviewTools();
			return;
		}

		// With no arguments the pickers choose the target and one form sets the options.
		const launched = parsedArgs.input === undefined;
		let input = parsedArgs.input ?? (await this.promptForReviewTarget());
		if (input === undefined) {
			this.showStatus("Review cancelled");
			return;
		}
		if (input.target === "commit" && input.ref === undefined) {
			const ref = await this.promptForReviewCommit();
			if (!ref) {
				this.showStatus("Review cancelled");
				return;
			}
			input = { ...input, ref };
		}
		if (launched) {
			// The engine, when the host offers one for this target; its own options join the form.
			const chosen = await this.promptForReviewEngine(engines, String(input.target), engine);
			if (chosen === undefined) {
				this.showStatus("Review cancelled");
				return;
			}
			engine = chosen;
			const offered = withReviewEngines(baseCommand, engines);
			command = engine === STANDARD_ENGINE_WORD ? offered : withReviewEngine(offered, engine, { inForm: true });
			// The form opens with what the launcher last started this engine with; the built-in review adds its models.
			const engineKey = chosen === STANDARD_ENGINE_WORD ? STANDARD_ENGINE_WORD : chosen.id;
			const models = chosen === STANDARD_ENGINE_WORD ? await this.reviewModelFields() : undefined;
			const fields = intentCommandForm(command, this.settingsManager.getReviewLastOptions(engineKey));
			const answered = await this.promptForReviewOptions(
				command,
				chosen === STANDARD_ENGINE_WORD
					? [...fields, ...(models?.fields ?? [])]
					: await this.withEngineModels(fields, chosen),
			);
			if (answered === undefined) {
				this.showStatus("Review cancelled");
				return;
			}
			const saved = models === undefined ? "" : await this.saveReviewModels(models.current, answered.values);
			if (saved === undefined) return;
			const remembered = new Set([
				...REMEMBERED_REVIEW_OPTIONS,
				...(chosen === STANDARD_ENGINE_WORD ? [] : reviewEngineParameterNames(chosen)),
			]);
			this.settingsManager.setReviewLastOptions(
				engineKey,
				Object.fromEntries(Object.entries(answered.input).filter(([name]) => remembered.has(name))),
			);
			input = {
				...input,
				...answered.input,
				...(chosen === STANDARD_ENGINE_WORD ? {} : { engine: reviewEngineWord(chosen, engines) }),
			};
			this.showStatus(
				`Equivalent command: /review ${formatIntentCommand(command, input)}${saved === "" ? "" : ` (saved ${saved})`}`,
			);
		} else if (engine !== undefined && engine !== STANDARD_ENGINE_WORD) {
			// What the engine costs, before it starts: the launcher's selector shows it, a command line does not.
			this.showStatus(
				`Reviewing with the ${engine.label} engine${named.viaSetting ? " (the reviewEngine setting)" : ""}.${engine.cost === undefined ? "" : ` ${engine.cost}`}`,
			);
		}

		await this.runReview(reviewEngineInput(input, engine));
	}

	/**
	 * Ask which engine reviews, when the host offers one for `target`: the standard review, and each such engine
	 * with its description and what it costs. The default (the `reviewEngine` setting, when it applies, else the
	 * standard engine) is first. Undefined when the selector is cancelled.
	 */
	private async promptForReviewEngine(
		engines: readonly RpcReviewEngine[],
		target: string,
		preferred: RpcReviewEngine | typeof STANDARD_ENGINE_WORD | undefined,
	): Promise<RpcReviewEngine | typeof STANDARD_ENGINE_WORD | undefined> {
		const usable = engines.filter((engine) => engine.targets.some((kind) => kind === target));
		if (usable.length === 0) return STANDARD_ENGINE_WORD;
		const fallback =
			typeof preferred === "object" && usable.some((engine) => engine.id === preferred.id)
				? preferred
				: STANDARD_ENGINE_WORD;
		const entries = [
			{
				engine: STANDARD_ENGINE_WORD as RpcReviewEngine | typeof STANDARD_ENGINE_WORD,
				text: "Standard: the built-in review",
			},
			...usable.map((engine) => ({
				engine,
				text: `${engine.label}: ${engine.description}${engine.cost === undefined ? "" : ` ${engine.cost}`}`,
			})),
		]
			.map((entry) => ({
				engine: entry.engine,
				label: `${sanitizeText(entry.text)}${entry.engine === fallback ? " (default)" : ""}`,
			}))
			.sort((a, b) => Number(b.engine === fallback) - Number(a.engine === fallback));
		const choice = await this.showExtensionSelector(
			"Review with which engine?",
			entries.map((entry) => entry.label),
		);
		return choice === undefined ? undefined : entries.find((entry) => entry.label === choice)?.engine;
	}

	/**
	 * Start a review through the conversation's review intent, with the configured auxiliary tools and the setup of
	 * the checkouts they run in; resolves its work id.
	 */
	private async startReview(start: ReviewEngineStart): Promise<string> {
		// Every engine gets the configured auxiliary tools, as the built-in review does.
		const tools = await this.getReviewToolsForRun();
		// A setup prepares the checkout the tools run in: without tools, there is none.
		const setup = tools.length === 0 ? undefined : this.settingsManager.getReviewSetup();
		const accepted = await this.store.client.intent("review", {
			...start.input,
			...(start.engineParams === undefined ? {} : { engineParams: start.engineParams }),
			...(tools.length === 0 ? {} : { tools }),
			...(setup === undefined ? {} : { setup }),
		} as IntentInput<"review">);
		const workId = accepted.result?.workId;
		if (workId === undefined) throw new Error("The review did not start");
		return workId;
	}

	/**
	 * Start a review as the conversation's detached `review` work (every engine runs the same way) and show the
	 * job list on it: its progress, steps, and detail, and its cancel key. The command returns once the review has
	 * started, before it captures what it reviews, so the conversation stays usable, and the footer's work line
	 * follows the review while the list is closed. A review that completes while the list still shows it opens its
	 * findings in a new conversation (`review_open_session`) and moves the client there; otherwise a status line says
	 * how it ended, and Open in /work opens its findings.
	 */
	private async runReview(start: ReviewEngineStart): Promise<void> {
		let workId: string;
		try {
			workId = await this.startReview(start);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		this.showWorkInspector(workId);
		this.openFindingsWhenDone(workId);
	}

	/** Open the findings of review `workId` once it completes, if the job list still shows it then. */
	private openFindingsWhenDone(workId: string): void {
		const check = (): void => {
			const item = this.work.item(workId);
			if (item?.outcome === undefined) return;
			unsubscribe();
			// A review that did not complete is reported as any work's end is (showWorkEnd).
			if (item.outcome !== "completed" || this.workInspector?.detailWorkId !== workId) return;
			void this.openReviewFindings(workId);
		};
		const unsubscribe = this.work.subscribe(check);
		check();
	}

	private async openReviewFindings(workId: string): Promise<void> {
		this.leaveWorkViews();
		// The review completed: the terminal keeps showing it done in the conversation of its findings.
		this.openingRunOutcome = workRunOutcome("completed");
		try {
			const opened = await this.store.client.intent("review_open_session", { runId: workId });
			if (opened.conversation === undefined || !(await this.store.showing(opened.conversation))) {
				this.showStatus("Opening the review's findings was cancelled; open them from /work.");
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		} finally {
			this.openingRunOutcome = undefined;
		}
	}

	/**
	 * `/compact [instructions]`: the host compacts the conversation. The
	 * compaction runs beside the TUI's other intents, so input sent meanwhile
	 * queues on the host, and the interrupt key stops it.
	 */
	private async handleCompactCommand(customInstructions?: string): Promise<void> {
		await this.clientConnected.promise;
		const messageCount = this.store.state.entries.filter((entry) => entry.type === "message").length;
		if (messageCount < 2) {
			this.showWarning("Nothing to compact (no messages yet)");
			return;
		}

		// A compaction already running takes this one's place.
		if (this.store.phase?.operation === "compaction") return;
		try {
			await this.sessions.compact(customInstructions);
		} catch {
			// The compaction's end reports how it failed.
		}
	}

	stop(fullscreenExitOutput = this.settingsManager.getFullscreenExitOutput()): void {
		// What the terminal keeps of Volt once it stops: nothing when it quits, the error when it fails.
		if (!this.programStatusFinal) {
			this.reportProgramStatus(this.settingsManager.getProgramStatus() ? this.exitProgramStatus : undefined);
			this.programStatusFinal = true;
		}
		this.leaveWorkViews();
		this.closeWorkTabs();
		this.workTabStrip.dispose();
		this.stopWorkTicker();
		this.workRowsCoalescer.dispose();
		this.unsubscribeWorkSource?.();
		this.unsubscribeWorkSource = undefined;
		this.work.dispose();
		this.catalogs.dispose();
		this.clearTurnDoneAlertTimer();
		this.clearPromptCacheAlertTimer();
		this.clearWorkSummaryTimer();
		this.stopWorkingElapsedTicker();
		if (this.loadingAnimation) {
			this.loadingAnimation.stop();
			this.loadingAnimation = undefined;
		}
		this.loading = undefined;
		this.loadingScreen.stop();
		this.opening = undefined;
		clearTimeout(this.openingTimer);
		this.openingTimer = undefined;
		this.composerBorder.stop();
		if (this.builtInHeader instanceof StartupHeaderComponent) {
			this.builtInHeader.stopAnimation();
		}
		this.globalInputUnsubscribe?.();
		this.globalInputUnsubscribe = undefined;
		this.planPaneInputUnsubscribe?.();
		this.planPaneInputUnsubscribe = undefined;
		this.footer.dispose();
		this.retryCountdown?.dispose();
		this.retryCountdown = undefined;
		if (this.isInitialized) {
			// The viewer is regular mode's: Volt exits as regular mode does, through a main screen renderer that never starts.
			// Starting it would send the terminal queries whose replies nobody reads.
			this.closeTranscriptViewer(false);
			this.stopInteractiveTui(fullscreenExitOutput);
			this.isInitialized = false;
		}
		// After the exit transcript rendered the rows: disposed tool call rows render nothing.
		this.transcript.dispose();
		this.cleanupAllScratchDirectories();
		this.unregisterSignalHandlers();
	}
}
