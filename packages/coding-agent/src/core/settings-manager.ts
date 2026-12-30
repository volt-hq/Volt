import { Buffer } from "node:buffer";
import type { ToolArgumentLimits, Transport } from "@hansjm10/volt-ai";
import { REVIEW_SETUP_COMMAND_MAX_CHARS, REVIEW_SETUP_TIMEOUT_MAX_MS } from "@hansjm10/volt-protocol";
import type { TuiMode as RendererTuiMode, ScrollViewScrollbar } from "@hansjm10/volt-tui";
import { randomUUID } from "crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "fs";
import { dirname, isAbsolute, join } from "path";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAME, getAgentDir } from "../config.ts";
import { writeDurableAtomicFileSync } from "../utils/durable-atomic-write.ts";
import { jsonFileErrorReason } from "../utils/json.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { ensurePrivateDirectorySync, hardenPrivateRegularFileSync } from "../utils/private-files.ts";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS, parseHttpIdleTimeoutMs } from "./http-dispatcher.ts";
import type { LspSettings } from "./lsp/config.ts";
import { isPersonality, type Personality } from "./personality.ts";

const DEFAULT_CONTEXT_WARNING_TOKENS = 350_000;
const DEFAULT_PROMPT_CACHE_KEEPALIVE_IDLE_MINUTES = 15;

export interface CompactionSettings {
	enabled?: boolean; // default: true
	reserveTokens?: number; // default: 16384
	keepRecentTokens?: number; // default: 20000
	/** Absolute auto-compaction thresholds keyed by exact provider/model ID. 0 uses the context-limit default. */
	modelThresholds?: Record<string, number>;
}

export interface BranchSummarySettings {
	reserveTokens?: number; // default: 16384 (tokens reserved for prompt + LLM response)
	skipPrompt?: boolean; // default: false - when true, skips "Summarize branch?" prompt and defaults to no summary
}

export interface ProviderRetrySettings {
	timeoutMs?: number; // SDK/provider request timeout in milliseconds
	maxRetries?: number; // provider-level retries of a rejected request (default: 0)
	maxRetryDelayMs?: number; // default: 60000 (max server-requested delay before failing)
}

export interface RetrySettings {
	enabled?: boolean; // default: true
	maxRetries?: number; // default: 6
	baseDelayMs?: number; // default: 2000 (exponential backoff: 2s, 4s, 8s, 16s, 32s, 64s)
	provider?: ProviderRetrySettings;
}

export type TurnDoneAlert = "off" | "bell" | "notify";
export type TuiMode = RendererTuiMode;
export type FullscreenExitOutput = "transcript" | "resume-hint";

export interface TerminalSettings {
	showImages?: boolean; // default: true (only relevant if terminal supports images)
	imageWidthCells?: number; // default: 60 (preferred inline image width in terminal cells)
	clearOnShrink?: boolean; // default: false (clear empty rows when content shrinks)
	scrollbackReplayLines?: number; // default: 3000 (most transcript lines regular mode redraws into scrollback after a resize or theme change)
	showTerminalProgress?: boolean; // default: false (OSC 9;4 terminal progress indicators)
	programStatus?: boolean; // default: true (OSC 7501 program status reports: idle, working, blocked, done, error)
	reportWorkingDirectory?: boolean; // default: true (OSC 7 report of the conversation's directory, for new tabs and splits)
	turnDoneAlert?: TurnDoneAlert; // default: "off" (bell or desktop notification when a turn finishes while the terminal is unfocused)
}

export interface ImageSettings {
	autoResize?: boolean; // default: true (resize images to 2000x2000 max for better model compatibility)
	blockImages?: boolean; // default: false - when true, prevents all images from being sent to LLM providers
}

export interface ThinkingBudgetsSettings {
	minimal?: number;
	low?: number;
	medium?: number;
	high?: number;
}

export interface MarkdownSettings {
	codeBlockIndent?: string; // default: "  "
}

export interface PromptCacheSettings {
	retention?: "short" | "long"; // default: "short" - "long" asks for the extended cache lifetime where the provider offers one (Anthropic: 1h, OpenAI: 24h)
	keepAlive?: boolean; // default: true - refresh renewing prompt caches shortly before expiry
	keepAliveIdleMinutes?: number; // default: 15 - keep refreshing this long after work settles; 0 = only while work runs
}

export interface PromptCacheKeepAliveConfig {
	enabled: boolean;
	idleWindowMs: number;
}

/** The `reviewSetup` setting: prepares the checkout a review's auxiliary tools run in, such as installing dependencies. */
export interface ReviewSetupSettings {
	/** A shell command run in the checkout's root. */
	command: string;
	/** How long it may run, in milliseconds: ten minutes by default, an hour at most. */
	timeoutMs?: number;
}

export interface WarningSettings {
	anthropicExtraUsage?: boolean; // default: true
	contextTokens?: number; // default: 350000; 0 disables the absolute context warning
}

export type DefaultProjectTrust = "ask" | "always" | "never";

export type TransportSetting = Transport;

export interface ProfileStorageSettings {
	/** Reserved for future per-profile auth isolation. Ignored by the MVP. */
	authDir?: string;
	/** Reserved for future per-profile session isolation. Ignored by the MVP. */
	sessionDir?: string;
}

export type ProfileSettings = Omit<
	Settings,
	| "lastChangelogVersion"
	| "defaultProfile"
	| "profiles"
	| "defaultProjectTrust"
	| "enableInstallTelemetry"
	| "enableAnalytics"
	| "trackingId"
	| "sessionDir"
> & {
	/** Reserved for future per-profile storage isolation. Ignored by the MVP. */
	storage?: ProfileStorageSettings;
};

/**
 * Package source for npm/git packages.
 * - String form: load all resources from the package
 * - Object form: store package metadata and optionally filter which resources to load
 */
export type PackageSource =
	| string
	| {
			source: string;
			scripts?: "never" | "allow";
			extensions?: string[];
			skills?: string[];
			prompts?: string[];
			themes?: string[];
	  };

export interface Settings {
	lastChangelogVersion?: string;
	defaultProfile?: string;
	profiles?: Record<string, ProfileSettings>;
	defaultProvider?: string;
	defaultModel?: string;
	personality?: Personality; // default: "default"
	defaultThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	defaultFastMode?: boolean; // New sessions on supported models; global settings and global profiles only
	transport?: TransportSetting; // default: "auto"
	steeringMode?: "all" | "one-at-a-time";
	followUpMode?: "all" | "one-at-a-time";
	theme?: string;
	compaction?: CompactionSettings;
	branchSummary?: BranchSummarySettings;
	retry?: RetrySettings;
	/** Independent byte and elapsed-time bounds on tool arguments before execution. */
	toolArgumentLimits?: ToolArgumentLimits;
	hideThinkingBlock?: boolean;
	shellPath?: string; // Custom shell path (e.g., for Cygwin users on Windows)
	quietStartup?: boolean;
	defaultProjectTrust?: DefaultProjectTrust; // default: "ask"; global setting only
	shellCommandPrefix?: string; // Prefix prepended to every bash command (e.g., "shopt -s expand_aliases" for alias support)
	requireBashDescription?: boolean; // default: true - every bash call must give a description, which titles its card
	npmCommand?: string[]; // Command used for npm package lookup/install operations, argv-style (e.g., ["mise", "exec", "node@20", "--", "npm"])
	collapseChangelog?: boolean; // Show condensed changelog after update (use /changelog for full)
	enableInstallTelemetry?: boolean; // default: true - anonymous version/update ping after changelog-detected updates
	enableAnalytics?: boolean; // default: false - opt-in analytics data sharing
	trackingId?: string; // analytics tracking identifier, generated when analytics is enabled
	packages?: PackageSource[]; // Array of npm/git package sources (string or object with filtering)
	extensionPaths?: string[]; // Array of local extension file paths or directories
	/** Per-extension state by manifest id: whether it is enabled, and its settings. */
	extensions?: Record<string, ExtensionEntrySettings>;
	skills?: string[]; // Array of local skill file paths or directories
	prompts?: string[]; // Array of local prompt template paths or directories
	themes?: string[]; // Array of local theme file paths or directories
	enableSkillCommands?: boolean; // default: true - register skills as /skill:name commands
	terminal?: TerminalSettings;
	images?: ImageSettings;
	enabledModels?: string[]; // Model patterns for cycling (same format as --models CLI flag)
	reviewModel?: string; // Discovery model for /review (falls back to the session model)
	reviewVerifierModel?: string; // Independent verification model for /review (falls back to reviewModel)
	reviewTools?: string[]; // Optional auxiliary tool names; immutable review snapshot tools are always active
	reviewSetup?: ReviewSetupSettings; // A shell command run in each checkout a review's auxiliary tools run in
	reviewEngine?: string; // The engine /review runs on without --engine: an extension's engine by name (default: standard)
	reviewLastOptions?: Record<string, Record<string, string | boolean | number>>; // What the /review launcher last changed, by engine id ("standard" for the built-in review)
	doubleEscapeAction?: "fork" | "tree" | "none"; // Action for double-escape with empty editor (default: "tree")
	treeFilterMode?: "default" | "no-tools" | "user-only" | "labeled-only" | "all"; // Default filter when opening /tree
	thinkingBudgets?: ThinkingBudgetsSettings; // Custom token budgets for thinking levels
	editorPaddingX?: number; // Horizontal padding for input editor (default: 0)
	autocompleteMaxVisible?: number; // Max visible items in autocomplete dropdown (default: 5)
	showHardwareCursor?: boolean; // Show terminal cursor while still positioning it for IME
	markdown?: MarkdownSettings;
	warnings?: WarningSettings;
	promptCache?: PromptCacheSettings;
	sessionDir?: string; // Custom session storage directory (same format as --session-dir CLI flag)
	httpProxy?: string; // Proxy URL applied as HTTP_PROXY and HTTPS_PROXY for Pi-managed HTTP clients
	httpIdleTimeoutMs?: number; // HTTP header/body idle timeout in milliseconds; 0 disables it
	websocketConnectTimeoutMs?: number; // WebSocket connect/open handshake timeout in milliseconds; 0 disables it
	lsp?: LspSettings; // LSP diagnostics after edit/write (see docs/lsp.md)
	codeMode?: CodeModeSettings;
	scratch?: ScratchSettings; // per-session scratch directories; global setting only
	remote?: RemoteSettings; // voltd daemon / remote access (see docs/daemon.md)
	tuiMode?: TuiMode; // default: "regular"
	fullscreenExitOutput?: FullscreenExitOutput; // default: "transcript"; no effect in regular mode
	fullscreenScrollbar?: ScrollViewScrollbar; // default: "auto"; no effect in regular mode
	collapseFinishedTurns?: boolean; // default: true; fullscreen and /transcript only
}

/** What settings hold for one extension, by manifest id, under `extensions.<id>`. */
export interface ExtensionEntrySettings {
	/** Whether the extension loads; true when absent. Open conversations load or unload it when it changes. */
	enabled?: boolean;
	/** Setting values by name, checked against the extension's manifest when read. */
	settings?: Record<string, string | boolean | number | null>;
	/**
	 * The extension's commands, by registered name, that paired remote devices may invoke though the extension did not
	 * mark them `remoteSafe`. Global settings only: a project's value is ignored.
	 */
	remoteSafeCommands?: string[];
}

/** Code mode: the `run_code` tool (see docs/settings.md). */
export interface CodeModeSettings {
	/** Adds `run_code` to a conversation's default active tools. Default: false. */
	enabled?: boolean;
}

/** How long an unused scratch directory is kept before the daemon removes it, by default. */
export const DEFAULT_SCRATCH_RETENTION_DAYS = 30;

/** Per-session scratch directories (see docs/settings.md). Global settings only: every session must agree on them. */
export interface ScratchSettings {
	/** Absolute directory (or `~/...`) that holds the scratch directories. Default: the system temp directory. */
	root?: string;
	/** Days an unused scratch directory is kept before the daemon removes it; 0 keeps them. Default: 30. */
	retentionDays?: number;
}

export interface RemoteSettings {
	/** Exact tool names taken away from conversations a phone opens. Global only: profiles and projects are ignored. */
	denyTools?: string[];
	/** Discover exact pull-request associations for trusted Work sessions. Default: true. */
	pullRequestDiscovery?: boolean;
	/** Advertise a paired host on private IPv4 networks. Global only, default true. */
	lanDiscovery?: boolean;
	/** The Volt relay environment of a computer without relay credentials. Global only, default `production`. */
	relay?: "production" | "testflight";
}

/** Deep merge records: overrides take precedence, nested objects merge recursively, arrays replace. */
function deepMergeRecord(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
	const result: Record<string, unknown> = { ...base };

	for (const [key, overrideValue] of Object.entries(overrides)) {
		if (overrideValue === undefined) {
			continue;
		}
		if (overrideValue === null) {
			delete result[key];
			continue;
		}

		const baseValue = Object.hasOwn(base, key) ? base[key] : undefined;
		// Defined, not assigned: a `__proto__` key from a settings file stays a plain property.
		defineOwnEnumerableProperty(
			result,
			key,
			isSettingsRecord(baseValue) && isSettingsRecord(overrideValue)
				? deepMergeRecord(baseValue, overrideValue)
				: overrideValue,
		);
	}

	return result;
}

/** Deep merge settings: project/overrides take precedence, nested objects merge recursively. */
function deepMergeSettings(base: Settings, overrides: Settings): Settings {
	return deepMergeRecord(base as Record<string, unknown>, overrides as Record<string, unknown>) as Settings;
}

function isRemoteSafeCommandList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((name) => typeof name === "string");
}

function normalizeProfileName(profile: string | undefined): string | undefined {
	const trimmed = profile?.trim();
	return trimmed ? trimmed : undefined;
}

function isSettingsRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSettingsObject(content: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(content);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		// The parser can quote private settings. Do not retain its error as a cause.
		throw new SyntaxError(jsonFileErrorReason(error));
	}
	if (!isSettingsRecord(value)) throw new Error("Settings must be a JSON object");
	return value;
}

function defineOwnEnumerableProperty(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, {
		value,
		enumerable: true,
		configurable: true,
		writable: true,
	});
}

function mergeModifiedModelThresholds(
	current: unknown,
	snapshot: unknown,
	modifiedModels: Set<string> | undefined,
): unknown {
	if (!modifiedModels || !isSettingsRecord(snapshot)) {
		return snapshot;
	}
	const merged: Record<string, unknown> = isSettingsRecord(current) ? { ...current } : {};
	for (const modelReference of modifiedModels) {
		defineOwnEnumerableProperty(merged, modelReference, snapshot[modelReference]);
	}
	return merged;
}

/** Replace one member, both in the live scope and against the latest version under the lock. */
function setExtensionMember(
	extensions: Record<string, unknown>,
	id: string,
	member: keyof ExtensionEntrySettings,
	value: unknown,
	baseExtensions?: Settings["extensions"],
): void {
	if (member === "settings") {
		// A profile replaces the whole map. Rebuild its clears from this base, not the snapshot's optimistic one.
		const inherited =
			isSettingsRecord(baseExtensions) && Object.hasOwn(baseExtensions, id)
				? baseExtensions[id]?.settings
				: undefined;
		const next: Record<string, unknown> = {};
		if (isSettingsRecord(inherited)) {
			for (const name of Object.keys(inherited)) defineOwnEnumerableProperty(next, name, null);
		}
		if (isSettingsRecord(value)) {
			for (const [name, setting] of Object.entries(value)) {
				if (setting !== null) defineOwnEnumerableProperty(next, name, setting);
			}
		}
		value = Object.keys(next).length ? next : undefined;
	}
	const current = Object.hasOwn(extensions, id) ? extensions[id] : undefined;
	// Clearing settings cannot undo a profile's explicit clear of the entire entry, including remote commands.
	if (
		current === null &&
		(value === undefined ||
			(member === "settings" && isSettingsRecord(value) && Object.values(value).every((v) => v === null)))
	)
		return;
	// Expanding a whole-entry clear must not let the other members inherit from the base again.
	const entry: Record<string, unknown> =
		current === null
			? { enabled: null, settings: null, remoteSafeCommands: null }
			: isSettingsRecord(current)
				? { ...current }
				: {};
	if (value === undefined) delete entry[member];
	else entry[member] = value;
	// Delete rather than assign undefined: profile normalization would turn it into a whole-entry clear.
	if (Object.keys(entry).length) defineOwnEnumerableProperty(extensions, id, entry);
	else delete extensions[id];
}

function mergeModifiedField(
	field: keyof Settings,
	current: unknown,
	snapshot: unknown,
	nestedKeys: Set<string> | undefined,
	modifiedModels: Set<string> | undefined,
	extensionMember: keyof ExtensionEntrySettings | undefined,
	baseExtensions?: Settings["extensions"],
): unknown {
	if (!nestedKeys || !isSettingsRecord(snapshot)) return snapshot;
	const merged = isSettingsRecord(current) ? { ...current } : {};
	for (const key of nestedKeys) {
		let value = Object.hasOwn(snapshot, key) ? snapshot[key] : undefined;
		if (field === "extensions" && extensionMember) {
			const member = isSettingsRecord(value) ? value[extensionMember] : undefined;
			setExtensionMember(merged, key, extensionMember, member, baseExtensions);
			continue;
		}
		if (field === "compaction" && key === "modelThresholds") {
			value = mergeModifiedModelThresholds(merged[key], value, modifiedModels);
		}
		defineOwnEnumerableProperty(merged, key, value);
	}
	return merged;
}

function normalizeProfileClears(profile: Record<string, unknown>): void {
	for (const key of Object.keys(profile)) {
		const value = profile[key];
		if (value === undefined) {
			profile[key] = null;
		} else if (isSettingsRecord(value)) {
			normalizeProfileClears(value);
		}
	}
}

function getOwnProfileSettings(settings: Settings, profileName: string): ProfileSettings | undefined {
	const profiles = settings.profiles;
	if (!isSettingsRecord(profiles) || !Object.hasOwn(profiles, profileName)) {
		return undefined;
	}

	const profile = profiles[profileName];
	return isSettingsRecord(profile) ? (profile as ProfileSettings) : undefined;
}

function cloneProfiles(profiles: Settings["profiles"]): Record<string, ProfileSettings> {
	const cloned: Record<string, ProfileSettings> = {};
	if (!isSettingsRecord(profiles)) {
		return cloned;
	}

	for (const [profileName, profile] of Object.entries(profiles)) {
		defineOwnEnumerableProperty(cloned, profileName, profile);
	}
	return cloned;
}

function sanitizeProfileSettings(profile: ProfileSettings | undefined): Settings {
	if (!profile) {
		return {};
	}

	const sanitized = structuredClone(profile) as Record<string, unknown>;
	delete sanitized.lastChangelogVersion;
	delete sanitized.defaultProfile;
	delete sanitized.profiles;
	delete sanitized.defaultProjectTrust;
	delete sanitized.enableInstallTelemetry;
	delete sanitized.enableAnalytics;
	delete sanitized.trackingId;
	delete sanitized.sessionDir;
	delete sanitized.storage;
	return sanitized as Settings;
}

function parseTimeoutSetting(value: unknown, settingName: string): number | undefined {
	const timeoutMs = parseHttpIdleTimeoutMs(value);
	if (timeoutMs !== undefined) {
		return timeoutMs;
	}
	if (value !== undefined) {
		throw new Error(`Invalid ${settingName} setting: ${String(value)}`);
	}
	return undefined;
}

export type SettingsScope = "global" | "project";

export interface SettingsManagerCreateOptions {
	projectTrusted?: boolean;
	profile?: string;
}

export interface SettingsStorage {
	/** The file that holds a scope's settings, which its load error names; a store without files has none. */
	settingsPath?(scope: SettingsScope): string;
	readCurrent(scope: SettingsScope): string | undefined;
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
}

export interface SettingsError {
	kind: "warning" | "load" | "write";
	scope: SettingsScope;
	error: Error;
}

interface ModifiedSetting {
	field: keyof Settings;
	nestedKey?: string;
}

type ModifiedProfileNestedFields = Map<string, Map<keyof Settings, Set<string>>>;

export class FileSettingsStorage implements SettingsStorage {
	private static readonly MAX_SETTINGS_BYTES = 4 * 1024 * 1024;
	private globalSettingsPath: string;
	private projectSettingsPath: string;

	constructor(cwd: string, agentDir: string) {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		this.globalSettingsPath = join(resolvedAgentDir, "settings.json");
		this.projectSettingsPath = join(resolvedCwd, CONFIG_DIR_NAME, "settings.json");
	}

	settingsPath(scope: SettingsScope): string {
		return scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
	}

	private acquireLockSyncWithRetry(path: string): () => void {
		const maxAttempts = 10;
		const delayMs = 20;
		let lastError: unknown;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				return lockfile.lockSync(path, { realpath: false });
			} catch (error) {
				const code =
					typeof error === "object" && error !== null && "code" in error
						? String((error as { code?: unknown }).code)
						: undefined;
				if (code !== "ELOCKED" || attempt === maxAttempts) {
					throw error;
				}
				lastError = error;
				const start = Date.now();
				while (Date.now() - start < delayMs) {
					// Sleep synchronously to avoid changing callers to async.
				}
			}
		}

		throw (lastError as Error) ?? new Error("Failed to acquire settings lock");
	}

	private prepareDirectory(scope: SettingsScope, directoryPath: string): void {
		if (scope === "global") {
			ensurePrivateDirectorySync(directoryPath);
			return;
		}
		mkdirSync(directoryPath, { recursive: true, mode: 0o755 });
		const stat = lstatSync(directoryPath);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`Refusing to use non-directory project settings path: ${directoryPath}`);
		}
	}

	private readSettingsFile(scope: SettingsScope, path: string): string | undefined {
		if (!existsSync(path)) return undefined;
		if (scope === "global") {
			hardenPrivateRegularFileSync(path);
		} else {
			const stat = lstatSync(path);
			// A link count of 0 is a file a writer replaced during the check, not a link.
			if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
				throw new Error(`Refusing to use non-regular project settings file: ${path}`);
			}
		}
		if (lstatSync(path).size > FileSettingsStorage.MAX_SETTINGS_BYTES) {
			throw new Error(`Settings file exceeds ${FileSettingsStorage.MAX_SETTINGS_BYTES} bytes: ${path}`);
		}
		return readFileSync(path, "utf-8");
	}

	private writeNext(scope: SettingsScope, path: string, next: string): void {
		if (Buffer.byteLength(next, "utf8") > FileSettingsStorage.MAX_SETTINGS_BYTES) {
			throw new Error(`Refusing to write settings larger than ${FileSettingsStorage.MAX_SETTINGS_BYTES} bytes`);
		}
		writeDurableAtomicFileSync(path, next, {
			directoryMode: scope === "global" ? 0o700 : 0o755,
			fileMode: scope === "global" ? 0o600 : 0o644,
		});
	}

	/** Reads without the lock: a writer replaces the file whole, so this sees the old text or the new one. */
	readCurrent(scope: SettingsScope): string | undefined {
		const path = this.settingsPath(scope);
		if (!existsSync(path)) return undefined;
		this.prepareDirectory(scope, dirname(path));
		return this.readSettingsFile(scope, path);
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const path = this.settingsPath(scope);
		const dir = dirname(path);

		let release: (() => void) | undefined;
		try {
			if (existsSync(path)) {
				this.prepareDirectory(scope, dir);
				release = this.acquireLockSyncWithRetry(path);
				const next = fn(this.readSettingsFile(scope, path));
				if (next !== undefined) this.writeNext(scope, path, next);
				return;
			}

			const initialNext = fn(undefined);
			if (initialNext === undefined) return;
			this.prepareDirectory(scope, dir);
			release = this.acquireLockSyncWithRetry(path);
			const current = this.readSettingsFile(scope, path);
			const next = current === undefined ? initialNext : fn(current);
			if (next !== undefined) this.writeNext(scope, path, next);
		} finally {
			if (release) {
				release();
			}
		}
	}
}

export class InMemorySettingsStorage implements SettingsStorage {
	private global: string | undefined;
	private project: string | undefined;

	readCurrent(scope: SettingsScope): string | undefined {
		return scope === "global" ? this.global : this.project;
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const next = fn(this.readCurrent(scope));
		if (next !== undefined) {
			if (scope === "global") {
				this.global = next;
			} else {
				this.project = next;
			}
		}
	}
}

/** Capture each setter's watermark before the next setter replaces it. Let every write finish before reporting failure. */
export async function settleSettingsWrites(settings: SettingsManager, setters: readonly (() => void)[]): Promise<void> {
	const outcomes = await Promise.allSettled(
		setters.map(async (set) => {
			set();
			await settings.flush();
		}),
	);
	const failed = outcomes.find((outcome) => outcome.status === "rejected");
	if (failed) throw failed.reason;
}

type ObservedPath =
	| ["extensions", string, keyof ExtensionEntrySettings]
	| ["compaction", "enabled"]
	| ["compaction", "modelThresholds", string];

interface SavedChange {
	scope: SettingsScope;
	path: ObservedPath;
	before: string | undefined;
	after: string | undefined;
}

function settingFingerprint(settings: Settings, path: ObservedPath): string | undefined {
	let value: unknown = settings;
	for (const key of path) {
		if (!isSettingsRecord(value) || !Object.hasOwn(value, key)) return undefined;
		value = value[key];
	}
	if (path[0] === "extensions" && path[2] === "settings" && isSettingsRecord(value)) {
		// Inheritance can reorder the keys or leave an empty map where a clear removed the live member.
		const keys = Object.keys(value);
		return keys.length ? JSON.stringify(value, keys.sort()) : undefined;
	}
	return JSON.stringify(value);
}

/** @internal Read the saved global scope without reloading the conversation or exposing its storage through the SDK. */
export let readGlobalSettingsSnapshot: (
	manager: SettingsManager,
) => Promise<Pick<SettingsManager, "getGlobalSettings" | "getLoadError">>;

/** @internal The terminal follows the host's resolved selection. No profile means base settings, not local defaults. */
export let followHostProfile: (manager: SettingsManager, profile: string | undefined) => void;

/** @internal A replacement display manager needs the host's selection before it first reads the defaults. */
export let createHostDisplaySettings: (
	cwd: string,
	projectTrusted: boolean,
	profile: string | undefined,
) => SettingsManager;

export class SettingsManager {
	private storage: SettingsStorage;
	private globalSettings: Settings;
	private projectSettings: Settings;
	private globalEffectiveSettings: Settings = {};
	private projectEffectiveSettings: Settings = {};
	private settings: Settings = {};
	private requestedProfile: string | null | undefined;
	private activeProfile: string | undefined;
	// A stored undefined inherits, null clears, and an error means a typo with no valid history in this scope.
	private readonly lastDefaults = new Map<SettingsScope, string | null | undefined | Error>();
	// Only implicit selections made under the current trust decision are safe to reuse. Null means no profile.
	private lastResolvedDefault: string | null | undefined;
	private reportedMissingProfiles = new Set<string>();
	private projectTrusted: boolean;
	private modifiedFields = new Set<keyof Settings>(); // Track global fields modified during session
	private modifiedNestedFields = new Map<keyof Settings, Set<string>>(); // Track global nested field modifications
	private modifiedProfileFields = new Map<string, Set<keyof Settings>>(); // Track global profile field modifications
	private modifiedProfileNestedFields: ModifiedProfileNestedFields = new Map(); // Track global profile nested field modifications
	/** Global threshold edits keyed by profile; undefined denotes the base global settings. */
	private modifiedCompactionThresholds = new Map<string | undefined, Set<string>>();
	private modifiedProjectFields = new Set<keyof Settings>(); // Track project fields modified during session
	private modifiedProjectNestedFields = new Map<keyof Settings, Set<string>>(); // Track project nested field modifications
	private modifiedProjectProfileFields = new Map<string, Set<keyof Settings>>(); // Track project profile field modifications
	private modifiedProjectProfileNestedFields: ModifiedProfileNestedFields = new Map(); // Track project profile nested field modifications
	private globalSettingsLoadError: Error | null = null; // Track if global settings file had parse errors
	private projectSettingsLoadError: Error | null = null; // Track if project settings file had parse errors
	/** Settled serialization lane; write errors are recorded without blocking later settings writes. */
	private writeQueue: Promise<void> = Promise.resolve();
	/** Latest accepted write, retained as a rejecting durability watermark for flush callers. */
	private writeWatermark: Promise<void> = Promise.resolve();
	private errors: SettingsError[] = [];
	private sessionOverrides: Settings = {}; // Runtime overrides (e.g. CLI flags), reapplied on every re-merge
	private readonly pendingNotifications = new Map<string, SavedChange>();
	private pendingScopeChange = false;
	// Only path keys survive a queue whose saved changes were superseded in live settings.
	private readonly withheldNotifications = { extensions: new Set<string>(), compaction: new Set<string>() };
	private readonly compactionListeners = new Set<() => void>();
	private compactionFingerprint = "";
	private readonly extensionSettingsListeners = new Set<() => void>();
	private extensionSettingsFingerprint = "";
	private extensionSettingsRevision = 0;
	private notifiedExtensionSettingsRevision = 0;

	private constructor(storage: SettingsStorage, projectTrusted: boolean, requestedProfile: string | null | undefined) {
		this.storage = storage;
		this.projectTrusted = projectTrusted;
		this.requestedProfile = requestedProfile;
		const global = this.tryLoadFromStorage("global");
		const project = this.tryLoadFromStorage("project");
		this.globalSettings = global.settings;
		this.globalSettingsLoadError = global.error;
		this.projectSettings = project.settings;
		this.projectSettingsLoadError = project.error;
		this.mergeEffectiveSettings();
	}

	private getProfileOverlay(settings: Settings, profileName: string | undefined): Settings {
		if (!profileName) {
			return {};
		}
		return sanitizeProfileSettings(getOwnProfileSettings(settings, profileName));
	}

	private applyProfile(settings: Settings, profileName: string | undefined): Settings {
		return deepMergeSettings(settings, this.getProfileOverlay(settings, profileName));
	}

	private reportMissingProfile(profileName: string): void {
		if (!this.projectTrusted || this.reportedMissingProfiles.has(profileName)) {
			return;
		}
		if (
			getOwnProfileSettings(this.globalSettings, profileName) ||
			getOwnProfileSettings(this.projectSettings, profileName)
		) {
			return;
		}
		this.reportedMissingProfiles.add(profileName);
		this.recordError("global", "warning", new Error(`Profile "${profileName}" was selected but is not defined`));
	}

	/** Keep the raw field for scoped reads and saves. Only the selector, never its overlay, survives a typo. */
	private settingsForMerge(scope: SettingsScope, raw: Settings): Settings {
		const retained = this.lastDefaults.get(scope);
		if (raw.defaultProfile === retained) return raw;
		const settings: Record<string, unknown> = { ...raw };
		if (retained === undefined || retained instanceof Error) delete settings.defaultProfile;
		else settings.defaultProfile = retained;
		return settings;
	}

	private resolveProfile(): string | null | Error {
		if (this.requestedProfile !== undefined) return this.requestedProfile;
		const project = this.lastDefaults.get("project");
		const selected = project === undefined ? this.lastDefaults.get("global") : project;
		// An initially masked or unreadable scope can become decisive on reload. Keep the conversation's
		// safe choice until repair, without inventing a default for either file or keeping stale permissions.
		if (selected instanceof Error)
			return this.lastResolvedDefault === undefined ? selected : this.lastResolvedDefault;
		this.lastResolvedDefault = normalizeProfileName(selected ?? undefined) ?? null;
		return this.lastResolvedDefault;
	}

	/** Re-merge effective settings from global, project, profile overlays, and session overrides */
	private mergeEffectiveSettings(reason: "refresh" | "save" | "withdrawTrust" = "refresh"): void {
		const selection = this.resolveProfile();
		// Withdrawing trust must remove both project-selected overlays even when selection is refused.
		if (selection instanceof Error) {
			if (reason !== "withdrawTrust") throw selection;
			// The base we publish now is safe to refresh until the global default is repaired.
			this.lastResolvedDefault = null;
		}
		const profileName = selection instanceof Error ? undefined : (selection ?? undefined);
		const project = this.projectTrusted ? this.settingsForMerge("project", this.projectSettings) : {};
		const global = this.settingsForMerge("global", this.globalSettings);
		this.activeProfile = profileName;
		this.globalEffectiveSettings = this.applyProfile(global, profileName);
		const projectProfileOverlay = this.getProfileOverlay(project, profileName);
		this.projectEffectiveSettings = deepMergeSettings(project, projectProfileOverlay);

		this.settings = this.applyProjectAndSessionOverrides(
			this.globalEffectiveSettings,
			projectProfileOverlay,
			project,
		);
		if (profileName) {
			this.reportMissingProfile(profileName);
		}
		const extensionSettings = JSON.stringify([
			this.globalEffectiveSettings.extensions ?? null,
			this.projectEffectiveSettings.extensions ?? null,
		]);
		if (extensionSettings !== this.extensionSettingsFingerprint) {
			this.extensionSettingsFingerprint = extensionSettings;
			this.extensionSettingsRevision++;
		}
		if (reason !== "save") {
			this.pendingNotifications.clear();
			this.pendingScopeChange = false;
			this.notifySettingsObservers(true);
		}
		if (selection instanceof Error) throw selection;
	}

	private applyProjectAndSessionOverrides(
		global: Settings,
		projectProfile: Settings,
		project = this.projectTrusted ? this.projectSettings : {},
	): Settings {
		let merged = deepMergeSettings(global, project);
		merged = deepMergeSettings(merged, projectProfile);
		return Object.keys(this.sessionOverrides).length ? deepMergeSettings(merged, this.sessionOverrides) : merged;
	}

	private publishSavedChanges(): void {
		const changed = new Set<ObservedPath[0]>();
		for (const [key, { scope, path, before, after }] of this.pendingNotifications) {
			const withheld = this.withheldNotifications[path[0]];
			if (before === after && !withheld.has(key)) continue;
			const live =
				path[0] === "compaction"
					? this.settings
					: scope === "global"
						? this.globalEffectiveSettings
						: this.projectEffectiveSettings;
			// A failed duplicate or sibling doesn't supersede this value. A different live value does.
			if (settingFingerprint(live, path) === after) changed.add(path[0]);
			else withheld.add(key);
		}
		this.pendingNotifications.clear();
		const scopeChanged = this.pendingScopeChange;
		this.pendingScopeChange = false;
		if (scopeChanged || changed.size) this.notifySettingsObservers(scopeChanged, changed);
	}

	private notifySettingsObservers(checkScope: boolean, saved?: Set<ObservedPath[0]>): void {
		// Saves are deduplicated per durable path, not by a live revision that includes failed siblings.
		const compactionSaved = saved?.has("compaction") ?? false;
		if (checkScope || compactionSaved) this.notifyCompactionSettingsChanged(compactionSaved);
		const extensionsChanged = checkScope && this.notifiedExtensionSettingsRevision !== this.extensionSettingsRevision;
		if (!extensionsChanged && !saved?.has("extensions")) return;
		this.withheldNotifications.extensions.clear();
		this.notifiedExtensionSettingsRevision = this.extensionSettingsRevision;
		for (const listener of this.extensionSettingsListeners) {
			try {
				listener();
			} catch {
				// Observers must not affect settings persistence.
			}
		}
	}

	/** Observe effective compaction preferences and their scope; saves notify after durability. */
	subscribeCompactionSettings(listener: () => void): () => void {
		this.compactionListeners.add(listener);
		return () => this.compactionListeners.delete(listener);
	}

	private notifyCompactionSettingsChanged(saved: boolean): void {
		const fingerprint = JSON.stringify({
			profile: this.activeProfile,
			compaction: this.settings.compaction,
			projectTrusted: this.projectTrusted,
			projectCompaction: this.projectSettings.compaction,
			projectProfileCompaction: this.getProfileOverlay(this.projectSettings, this.activeProfile).compaction,
			runtimeCompaction: this.sessionOverrides.compaction,
			globalLoadError: this.globalSettingsLoadError?.message,
			projectLoadError: this.projectSettingsLoadError?.message,
		});
		if (!saved && fingerprint === this.compactionFingerprint) return;
		this.withheldNotifications.compaction.clear();
		this.compactionFingerprint = fingerprint;
		for (const listener of this.compactionListeners) {
			try {
				listener();
			} catch {
				// Presentation observers must not affect settings persistence.
			}
		}
	}

	/** Why a global compaction edit would be unsafe or ineffective in this scope. */
	getCompactionWriteDisabledReason(field: "enabled" | "modelThresholds", modelReference?: string): string | undefined {
		if (this.globalSettingsLoadError) return "Host global settings could not be loaded; repair them and reload";
		if (this.projectSettingsLoadError) return "Host project settings could not be loaded; repair them and reload";
		const path = ["compaction", field, ...(field === "modelThresholds" ? [modelReference ?? ""] : [])];
		const overridesPath = (settings: Settings): boolean => {
			let current: unknown = settings;
			for (const key of path) {
				if (!isSettingsRecord(current)) return true;
				if (!Object.hasOwn(current, key) || current[key] === undefined) return false;
				current = current[key];
			}
			return true;
		};
		if (overridesPath(this.sessionOverrides))
			return "A runtime override controls this setting; global edits would not apply";
		if (this.projectTrusted && overridesPath(this.getProfileOverlay(this.projectSettings, this.activeProfile))) {
			return `Trusted project profile "${this.activeProfile}" overrides this setting; edit it on the host`;
		}
		if (this.projectTrusted && overridesPath(this.projectSettings)) {
			return "Trusted project settings override this setting; edit them on the host";
		}
		return undefined;
	}

	/** Create a SettingsManager that loads from files */
	static create(
		cwd: string,
		agentDir: string = getAgentDir(),
		options: SettingsManagerCreateOptions = {},
	): SettingsManager {
		const storage = new FileSettingsStorage(cwd, agentDir);
		return SettingsManager.fromStorage(storage, options);
	}

	/** Create a SettingsManager from an arbitrary storage backend */
	static fromStorage(storage: SettingsStorage, options: SettingsManagerCreateOptions = {}): SettingsManager {
		return new SettingsManager(storage, options.projectTrusted ?? true, normalizeProfileName(options.profile));
	}

	static {
		createHostDisplaySettings = (cwd, projectTrusted, profile) =>
			new SettingsManager(new FileSettingsStorage(cwd, getAgentDir()), projectTrusted, profile ?? null);
		followHostProfile = (manager, profile) => {
			const selection = profile ?? null;
			if (manager.requestedProfile !== selection) manager.selectProfile(selection);
		};
		readGlobalSettingsSnapshot = async (manager) => {
			await manager.writeQueue;
			return SettingsManager.fromStorage(manager.storage, { projectTrusted: false });
		};
	}

	/** Create an in-memory SettingsManager (no file I/O) */
	static inMemory(settings: Partial<Settings> = {}, options: SettingsManagerCreateOptions = {}): SettingsManager {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () => JSON.stringify(settings, null, 2));
		return SettingsManager.fromStorage(storage, options);
	}

	private tryLoadFromStorage(scope: SettingsScope): { settings: Settings; error: Error | null } {
		if (scope === "project" && !this.projectTrusted) return { settings: {}, error: null };
		try {
			const content = this.storage.readCurrent(scope);
			const settings = content ? parseSettingsObject(content) : {};
			const warnings = SettingsManager.validateSettingsAt(settings, "", scope);
			if (isSettingsRecord(settings.profiles)) {
				for (const [name, profile] of Object.entries(settings.profiles)) {
					if (isSettingsRecord(profile)) {
						warnings.push(...SettingsManager.validateSettingsAt(profile, `profiles.${name}.`, scope));
					}
				}
			}
			const value = settings.defaultProfile;
			if (value === undefined || value === null || typeof value === "string") {
				this.lastDefaults.set(scope, value);
			} else {
				const warning = new Error(
					`Invalid ${scope} setting "defaultProfile": set it to a profile name or null, or remove the field`,
				);
				if (!this.lastDefaults.has(scope)) this.lastDefaults.set(scope, warning);
				warnings.push(warning);
			}
			for (const error of warnings) this.recordError(scope, "warning", error);
			return { settings, error: null };
		} catch (cause) {
			const reason = jsonFileErrorReason(cause);
			const path = this.storage.settingsPath?.(scope);
			const error = new Error(path === undefined ? reason : `${reason}\n\nFile: ${path}`, { cause });
			this.recordError(scope, "load", error);
			return { settings: {}, error };
		}
	}

	/** Validate a freshly parsed settings object or profile before it participates in a merge. */
	private static validateSettingsAt(settings: Record<string, unknown>, path: string, scope: SettingsScope): Error[] {
		const errors: Error[] = [];
		for (const key of ["extensionPaths", "skills", "prompts", "themes"]) {
			const value = settings[key];
			// A profile can explicitly clear the inherited list.
			if (value === undefined || (path && value === null)) continue;
			if (!Array.isArray(value)) {
				delete settings[key];
				errors.push(new Error(`"${path}${key}" must be a list of paths; it is ignored`));
				continue;
			}
			// Keep valid exclusions even when another entry is malformed.
			const paths = value.filter((entry) => typeof entry === "string");
			if (paths.length === value.length) continue;
			if (paths.length) settings[key] = paths;
			else delete settings[key];
			errors.push(new Error(`"${path}${key}" must contain only strings; non-string entries are ignored`));
		}
		// `extensions` holds a list of paths, which `extensionPaths` now holds.
		if (Array.isArray(settings.extensions)) {
			errors.push(
				new Error(`"${path}extensions" holds a list of paths and is ignored; rename it to "${path}extensionPaths"`),
			);
		} else if (isSettingsRecord(settings.extensions)) {
			for (const [id, entry] of Object.entries(settings.extensions)) {
				const commands: unknown = isSettingsRecord(entry) ? entry.remoteSafeCommands : undefined;
				// A profile clears an inherited value with `null`.
				if (commands === undefined || commands === null) continue;
				const setting = `"${path}extensions.${id}.remoteSafeCommands"`;
				if (scope === "project") {
					errors.push(new Error(`${setting} is ignored in project settings; set it in the global settings`));
				} else if (!isRemoteSafeCommandList(commands)) {
					errors.push(new Error(`${setting} must be a list of command names; it is ignored`));
				}
			}
		}
		const retention = isSettingsRecord(settings.promptCache) ? settings.promptCache.retention : undefined;
		if (retention !== undefined && retention !== "short" && retention !== "long") {
			errors.push(
				new Error(
					`"${path}promptCache.retention" must be "short" or "long"; ${JSON.stringify(retention)} is ignored`,
				),
			);
		}
		return errors;
	}

	getGlobalSettings(): Settings {
		return structuredClone(this.globalSettings);
	}

	getProjectSettings(): Settings {
		return structuredClone(this.projectSettings);
	}

	getGlobalEffectiveSettings(): Settings {
		return structuredClone(this.globalEffectiveSettings);
	}

	getProjectEffectiveSettings(): Settings {
		return structuredClone(this.projectEffectiveSettings);
	}

	getActiveProfile(): string | undefined {
		return this.activeProfile;
	}

	getRequestedProfile(): string | undefined {
		return this.requestedProfile ?? undefined;
	}

	getProfileNames(): string[] {
		const names = new Set<string>();
		const addProfileNames = (profiles: Settings["profiles"]) => {
			if (!isSettingsRecord(profiles)) {
				return;
			}
			for (const [profileName, profile] of Object.entries(profiles)) {
				if (isSettingsRecord(profile)) {
					names.add(profileName);
				}
			}
		};

		addProfileNames(this.globalSettings.profiles);
		if (this.projectTrusted) {
			addProfileNames(this.projectSettings.profiles);
		}
		return [...names].sort((a, b) => a.localeCompare(b));
	}

	hasProfile(profile: string): boolean {
		const profileName = normalizeProfileName(profile);
		if (!profileName) {
			return false;
		}
		return (
			getOwnProfileSettings(this.globalSettings, profileName) !== undefined ||
			(this.projectTrusted && getOwnProfileSettings(this.projectSettings, profileName) !== undefined)
		);
	}

	ensureGlobalProfile(profile: string): string {
		const profileName = normalizeProfileName(profile);
		if (!profileName) {
			throw new Error("Profile name cannot be empty");
		}
		if (getOwnProfileSettings(this.globalSettings, profileName)) {
			return profileName;
		}

		this.globalSettings.profiles = cloneProfiles(this.globalSettings.profiles);
		defineOwnEnumerableProperty(this.globalSettings.profiles, profileName, {});
		this.markProfileModified(profileName);
		this.save();
		return profileName;
	}

	setActiveProfile(profile: string | undefined): void {
		this.selectProfile(normalizeProfileName(profile));
	}

	private selectProfile(profile: string | null | undefined): void {
		const previous = this.requestedProfile;
		this.requestedProfile = profile;
		this.reportedMissingProfiles.clear();
		try {
			this.mergeEffectiveSettings();
		} catch (error) {
			// A refused return to the defaults must not lose the explicit selection on the next reload.
			this.requestedProfile = previous;
			throw error;
		}
	}

	rememberActiveProfile(): void {
		const profile = this.activeProfile;
		if (!profile || this.getLoadError("global")) return;

		this.enqueueWrite("global", () => {
			let matches = false;
			const written = this.writeSettings("global", (current) => {
				// The host may have saved a new profile, or a failed edit may have created one only in memory.
				if (!getOwnProfileSettings(current, profile)) return undefined;
				matches =
					typeof current.defaultProfile === "string" && normalizeProfileName(current.defaultProfile) === profile;
				return matches ? undefined : { ...current, defaultProfile: profile };
			});
			if (written || matches) {
				const previousProfile = this.activeProfile;
				this.globalSettings.defaultProfile = profile;
				this.lastDefaults.set("global", profile);
				this.mergeEffectiveSettings("save");
				// The explicit selection may have been cleared while this write was queued.
				if (this.activeProfile !== previousProfile) this.pendingScopeChange = true;
			}
			if (!written) return "skipped";
		});
	}

	isProjectTrusted(): boolean {
		return this.projectTrusted;
	}

	setProjectTrusted(trusted: boolean): void {
		if (this.projectTrusted === trusted) {
			return;
		}

		this.projectTrusted = trusted;
		this.lastResolvedDefault = undefined;
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();
		this.modifiedProjectProfileFields.clear();
		this.modifiedProjectProfileNestedFields.clear();

		if (!trusted) {
			this.lastDefaults.delete("project");
			this.projectSettings = {};
			this.projectSettingsLoadError = null;
			this.mergeEffectiveSettings("withdrawTrust");
			return;
		}

		const projectLoad = this.tryLoadFromStorage("project");
		this.projectSettings = projectLoad.settings;
		this.projectSettingsLoadError = projectLoad.error;
		this.mergeEffectiveSettings();
	}

	async reload(): Promise<void> {
		await this.writeQueue;
		const globalLoad = this.tryLoadFromStorage("global");
		if (!globalLoad.error) this.globalSettings = globalLoad.settings;
		this.globalSettingsLoadError = globalLoad.error;

		this.modifiedFields.clear();
		this.modifiedNestedFields.clear();
		this.modifiedProfileFields.clear();
		this.modifiedProfileNestedFields.clear();
		this.modifiedCompactionThresholds.clear();
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();
		this.modifiedProjectProfileFields.clear();
		this.modifiedProjectProfileNestedFields.clear();

		const projectLoad = this.tryLoadFromStorage("project");
		if (!projectLoad.error) this.projectSettings = projectLoad.settings;
		this.projectSettingsLoadError = projectLoad.error;

		this.mergeEffectiveSettings();
	}

	/** Apply additional overrides on top of current settings. Overrides persist across reload() and re-merges. */
	applyOverrides(overrides: Partial<Settings>): void {
		this.sessionOverrides = deepMergeSettings(this.sessionOverrides, overrides);
		this.mergeEffectiveSettings();
	}

	/** Mark a global field as modified during this session */
	private markModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedFields.add(field);
		if (nestedKey) {
			if (!this.modifiedNestedFields.has(field)) {
				this.modifiedNestedFields.set(field, new Set());
			}
			this.modifiedNestedFields.get(field)!.add(nestedKey);
		}
	}

	/** Mark a project field as modified during this session */
	private markProjectModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedProjectFields.add(field);
		if (nestedKey) {
			if (!this.modifiedProjectNestedFields.has(field)) {
				this.modifiedProjectNestedFields.set(field, new Set());
			}
			this.modifiedProjectNestedFields.get(field)!.add(nestedKey);
		}
	}

	private trackProfileNestedField(
		modifiedNestedFields: ModifiedProfileNestedFields,
		profileName: string,
		field: keyof Settings,
		nestedKey: string,
	): void {
		let profileNestedFields = modifiedNestedFields.get(profileName);
		if (!profileNestedFields) {
			profileNestedFields = new Map();
			modifiedNestedFields.set(profileName, profileNestedFields);
		}
		if (!profileNestedFields.has(field)) {
			profileNestedFields.set(field, new Set());
		}
		profileNestedFields.get(field)!.add(nestedKey);
	}

	private markProfileModified(profileName: string, field?: keyof Settings, nestedKey?: string): void {
		this.modifiedFields.add("profiles");
		if (!this.modifiedProfileFields.has(profileName)) {
			this.modifiedProfileFields.set(profileName, new Set());
		}
		if (field !== undefined) {
			this.modifiedProfileFields.get(profileName)!.add(field);
			if (nestedKey) {
				this.trackProfileNestedField(this.modifiedProfileNestedFields, profileName, field, nestedKey);
			}
		}
	}

	private markProjectProfileModified(profileName: string, field: keyof Settings, nestedKey?: string): void {
		this.modifiedProjectFields.add("profiles");
		if (!this.modifiedProjectProfileFields.has(profileName)) {
			this.modifiedProjectProfileFields.set(profileName, new Set());
		}
		this.modifiedProjectProfileFields.get(profileName)!.add(field);
		if (nestedKey) {
			this.trackProfileNestedField(this.modifiedProjectProfileNestedFields, profileName, field, nestedKey);
		}
	}

	private assertProjectTrustedForWrite(): void {
		if (!this.projectTrusted) {
			throw new Error("Project is not trusted; refusing to write project settings");
		}
	}

	private recordError(scope: SettingsScope, kind: SettingsError["kind"], error: unknown): void {
		const normalizedError = error instanceof Error ? error : new Error(String(error));
		this.errors.push({ kind, scope, error: normalizedError });
	}

	private clearModifiedScope(scope: SettingsScope): void {
		if (scope === "global") {
			this.modifiedFields.clear();
			this.modifiedNestedFields.clear();
			this.modifiedProfileFields.clear();
			this.modifiedProfileNestedFields.clear();
			this.modifiedCompactionThresholds.clear();
			return;
		}

		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();
		this.modifiedProjectProfileFields.clear();
		this.modifiedProjectProfileNestedFields.clear();
	}

	private enqueueWrite(scope: SettingsScope, task: () => "skipped" | undefined): void {
		const previous = this.writeWatermark;
		// A blocked save must reject the same flush() as a failed disk write.
		const loadError = this.getLoadError(scope);
		const write = this.writeQueue.then(() => {
			try {
				if (scope === "project") {
					this.assertProjectTrustedForWrite();
				}
				if (loadError) {
					throw new Error(`Host ${scope} settings could not be loaded; repair them and reload`, {
						cause: loadError,
					});
				}
				// A no-op inherits the previous flush outcome without reporting its failure a second time.
				return task() === "skipped" ? previous : undefined;
			} catch (error) {
				this.recordError(scope, "write", error);
				throw error;
			} finally {
				if (this.writeWatermark === write) this.publishSavedChanges();
			}
		});
		this.writeQueue = write.catch(() => {});
		this.writeWatermark = write;
	}

	private cloneModifiedNestedFields(source: Map<keyof Settings, Set<string>>): Map<keyof Settings, Set<string>> {
		const snapshot = new Map<keyof Settings, Set<string>>();
		for (const [key, value] of source.entries()) {
			snapshot.set(key, new Set(value));
		}
		return snapshot;
	}

	private cloneModifiedProfileFields(source: Map<string, Set<keyof Settings>>): Map<string, Set<keyof Settings>> {
		const snapshot = new Map<string, Set<keyof Settings>>();
		for (const [profileName, fields] of source.entries()) {
			snapshot.set(profileName, new Set(fields));
		}
		return snapshot;
	}

	private cloneModifiedProfileNestedFields(source: ModifiedProfileNestedFields): ModifiedProfileNestedFields {
		const snapshot: ModifiedProfileNestedFields = new Map();
		for (const [profileName, profileNestedFields] of source.entries()) {
			const clonedNestedFields = new Map<keyof Settings, Set<string>>();
			for (const [field, nestedFields] of profileNestedFields.entries()) {
				clonedNestedFields.set(field, new Set(nestedFields));
			}
			snapshot.set(profileName, clonedNestedFields);
		}
		return snapshot;
	}

	private writeSettings(scope: SettingsScope, merge: (current: Settings) => Settings | undefined): boolean {
		let next: string | undefined;
		this.storage.withLock(scope, (current) => {
			const settings = current ? parseSettingsObject(current) : {};
			next = JSON.stringify(merge(settings), null, 2);
			return next;
		});
		return next !== undefined;
	}

	private persistScopedSettings(
		scope: SettingsScope,
		snapshotSettings: Settings,
		modifiedFields: Set<keyof Settings>,
		modifiedNestedFields: Map<keyof Settings, Set<string>>,
		modifiedProfileFields: Map<string, Set<keyof Settings>>,
		modifiedProfileNestedFields: ModifiedProfileNestedFields,
		extensionMember?: keyof ExtensionEntrySettings,
		modifiedCompactionThresholds?: Map<string | undefined, Set<string>>,
	): void {
		const profile = this.activeProfile;
		const nested = profile ? modifiedProfileNestedFields.get(profile) : modifiedNestedFields;
		const paths: ObservedPath[] = [];
		if (extensionMember) {
			for (const id of nested?.get("extensions") ?? []) paths.push(["extensions", id, extensionMember]);
		}
		if (nested?.get("compaction")?.has("enabled")) paths.push(["compaction", "enabled"]);
		for (const model of modifiedCompactionThresholds?.get(profile) ?? [])
			paths.push(["compaction", "modelThresholds", model]);

		let changes: SavedChange[] = [];
		this.writeSettings(scope, (currentFileSettings) => {
			const mergedSettings: Settings = { ...currentFileSettings };
			for (const field of modifiedFields) {
				if (field === "trackingId" && currentFileSettings.trackingId) continue;
				if (field === "profiles" && modifiedProfileFields.size > 0) {
					const currentProfiles = isSettingsRecord(currentFileSettings.profiles)
						? currentFileSettings.profiles
						: {};
					const snapshotProfiles = isSettingsRecord(snapshotSettings.profiles) ? snapshotSettings.profiles : {};
					const mergedProfiles: Record<string, unknown> = {};
					for (const [profileName, profile] of Object.entries(currentProfiles)) {
						defineOwnEnumerableProperty(mergedProfiles, profileName, profile);
					}

					for (const [profileName, profileFields] of modifiedProfileFields.entries()) {
						const currentProfile: Record<string, unknown> =
							Object.hasOwn(currentProfiles, profileName) && isSettingsRecord(currentProfiles[profileName])
								? currentProfiles[profileName]
								: {};
						const snapshotProfile: Record<string, unknown> =
							Object.hasOwn(snapshotProfiles, profileName) && isSettingsRecord(snapshotProfiles[profileName])
								? snapshotProfiles[profileName]
								: {};
						if (profileFields.size === 0) {
							defineOwnEnumerableProperty(mergedProfiles, profileName, snapshotProfile);
							continue;
						}
						const mergedProfile: Record<string, unknown> = {};
						const profileNestedFields = modifiedProfileNestedFields.get(profileName);
						for (const [profileField, profileValue] of Object.entries(currentProfile)) {
							defineOwnEnumerableProperty(mergedProfile, profileField, profileValue);
						}
						for (const profileField of profileFields) {
							const value = mergeModifiedField(
								profileField,
								currentProfile[profileField],
								snapshotProfile[profileField],
								profileNestedFields?.get(profileField),
								modifiedCompactionThresholds?.get(profileName),
								extensionMember,
								currentFileSettings.extensions,
							);
							defineOwnEnumerableProperty(mergedProfile, profileField, value);
						}
						defineOwnEnumerableProperty(mergedProfiles, profileName, mergedProfile);
					}

					mergedSettings.profiles = mergedProfiles as Record<string, ProfileSettings>;
				} else {
					const value = mergeModifiedField(
						field,
						currentFileSettings[field],
						snapshotSettings[field],
						modifiedNestedFields.get(field),
						modifiedCompactionThresholds?.get(undefined),
						extensionMember,
					);
					defineOwnEnumerableProperty(mergedSettings as Record<string, unknown>, field, value);
				}
			}

			// The locked input, not the optimistic cache, tells us whether this write changed anything.
			if (paths.length) {
				const effective = (settings: Settings) => {
					const scoped = this.applyProfile(settings, profile);
					if (extensionMember) return scoped;
					const project = this.projectTrusted ? this.getProfileOverlay(this.projectSettings, profile) : {};
					return this.applyProjectAndSessionOverrides(scoped, project);
				};
				const before = effective(currentFileSettings);
				const after = effective(mergedSettings);
				changes = paths.map((path) => ({
					scope,
					path,
					before: settingFingerprint(before, path),
					after: settingFingerprint(after, path),
				}));
			}
			return mergedSettings;
		});
		// Only a successful write contributes. Coalesce each member from its first value to its last.
		for (const change of changes) {
			const key = JSON.stringify([scope, profile, ...change.path]);
			const pending = this.pendingNotifications.get(key);
			if (pending) pending.after = change.after;
			else this.pendingNotifications.set(key, change);
		}
	}

	private save(extensionMember?: keyof ExtensionEntrySettings): void {
		this.mergeEffectiveSettings("save");

		const snapshotGlobalSettings = structuredClone(this.globalSettings);
		const modifiedFields = new Set(this.modifiedFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedNestedFields);
		const modifiedProfileFields = this.cloneModifiedProfileFields(this.modifiedProfileFields);
		const modifiedProfileNestedFields = this.cloneModifiedProfileNestedFields(this.modifiedProfileNestedFields);
		const modifiedCompactionThresholds = structuredClone(this.modifiedCompactionThresholds);
		// Transfer ownership now, before a second setter can snapshot the same edits.
		this.clearModifiedScope("global");

		this.enqueueWrite("global", () => {
			this.persistScopedSettings(
				"global",
				snapshotGlobalSettings,
				modifiedFields,
				modifiedNestedFields,
				modifiedProfileFields,
				modifiedProfileNestedFields,
				extensionMember,
				modifiedCompactionThresholds,
			);
		});
	}

	private saveProjectSettings(settings: Settings, extensionMember?: keyof ExtensionEntrySettings): void {
		this.assertProjectTrustedForWrite();
		this.projectSettings = structuredClone(settings);
		this.mergeEffectiveSettings("save");

		const snapshotProjectSettings = structuredClone(this.projectSettings);
		const modifiedFields = new Set(this.modifiedProjectFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedProjectNestedFields);
		const modifiedProfileFields = this.cloneModifiedProfileFields(this.modifiedProjectProfileFields);
		const modifiedProfileNestedFields = this.cloneModifiedProfileNestedFields(
			this.modifiedProjectProfileNestedFields,
		);
		this.clearModifiedScope("project");
		this.enqueueWrite("project", () => {
			this.persistScopedSettings(
				"project",
				snapshotProjectSettings,
				modifiedFields,
				modifiedNestedFields,
				modifiedProfileFields,
				modifiedProfileNestedFields,
				extensionMember,
			);
		});
	}

	private updateProfileSettings(settings: Settings, profileName: string, update: (settings: Settings) => void): void {
		settings.profiles = cloneProfiles(settings.profiles);
		const profileSettings = structuredClone(getOwnProfileSettings(settings, profileName) ?? {}) as Settings;
		update(profileSettings);
		normalizeProfileClears(profileSettings as Record<string, unknown>);
		defineOwnEnumerableProperty(settings.profiles, profileName, profileSettings);
	}

	private updateGlobalSettings(
		field: keyof Settings,
		update: (settings: Settings) => void,
		nestedKey?: string,
		extensionMember?: keyof ExtensionEntrySettings,
	): void {
		this.updateGlobalSettingsFields([{ field, nestedKey }], update, extensionMember);
	}

	private updateGlobalSettingsFields(
		modifiedSettings: ModifiedSetting[],
		update: (settings: Settings) => void,
		extensionMember?: keyof ExtensionEntrySettings,
	): void {
		if (this.activeProfile) {
			this.updateProfileSettings(this.globalSettings, this.activeProfile, update);
			for (const modifiedSetting of modifiedSettings) {
				this.markProfileModified(this.activeProfile, modifiedSetting.field, modifiedSetting.nestedKey);
			}
		} else {
			update(this.globalSettings);
			for (const modifiedSetting of modifiedSettings) {
				this.markModified(modifiedSetting.field, modifiedSetting.nestedKey);
			}
		}
		this.save(extensionMember);
	}

	private updateProjectSettings(
		field: keyof Settings,
		update: (settings: Settings) => void,
		nestedKey?: string,
		extensionMember?: keyof ExtensionEntrySettings,
	): void {
		this.updateProjectSettingsFields([{ field, nestedKey }], update, extensionMember);
	}

	private updateProjectSettingsFields(
		modifiedSettings: ModifiedSetting[],
		update: (settings: Settings) => void,
		extensionMember?: keyof ExtensionEntrySettings,
	): void {
		this.assertProjectTrustedForWrite();
		const projectSettings = structuredClone(this.projectSettings);
		if (this.activeProfile) {
			this.updateProfileSettings(projectSettings, this.activeProfile, update);
			for (const modifiedSetting of modifiedSettings) {
				this.markProjectProfileModified(this.activeProfile, modifiedSetting.field, modifiedSetting.nestedKey);
			}
		} else {
			update(projectSettings);
			for (const modifiedSetting of modifiedSettings) {
				this.markProjectModified(modifiedSetting.field, modifiedSetting.nestedKey);
			}
		}
		this.saveProjectSettings(projectSettings, extensionMember);
	}

	async flush(): Promise<void> {
		await this.writeWatermark;
	}

	/** The scope's latest load failure, independent of whether its diagnostics were reported. */
	getLoadError(scope: SettingsScope): Error | null {
		return scope === "global" ? this.globalSettingsLoadError : this.projectSettingsLoadError;
	}

	/** Drain diagnostics for display. Use getLoadError() and flush() for load and write outcomes. */
	drainErrors(): SettingsError[] {
		const drained = [...this.errors];
		this.errors = [];
		return drained;
	}

	getLastChangelogVersion(): string | undefined {
		return this.settings.lastChangelogVersion;
	}

	setLastChangelogVersion(version: string): void {
		this.globalSettings.lastChangelogVersion = version;
		this.markModified("lastChangelogVersion");
		this.save();
	}

	getSessionDir(): string | undefined {
		const sessionDir = this.settings.sessionDir;
		return sessionDir ? normalizePath(sessionDir) : sessionDir;
	}

	getDefaultProvider(): string | undefined {
		return this.settings.defaultProvider;
	}

	getDefaultModel(): string | undefined {
		return this.settings.defaultModel;
	}

	getPersonality(): Personality {
		return isPersonality(this.settings.personality) ? this.settings.personality : "default";
	}

	setPersonality(personality: Personality): void {
		this.updateGlobalSettings("personality", (settings) => {
			settings.personality = personality;
		});
	}

	setDefaultProvider(provider: string): void {
		this.updateGlobalSettings("defaultProvider", (settings) => {
			settings.defaultProvider = provider;
		});
	}

	setDefaultModel(modelId: string): void {
		this.updateGlobalSettings("defaultModel", (settings) => {
			settings.defaultModel = modelId;
		});
	}

	setDefaultModelAndProvider(provider: string, modelId: string): void {
		this.updateGlobalSettingsFields([{ field: "defaultProvider" }, { field: "defaultModel" }], (settings) => {
			settings.defaultProvider = provider;
			settings.defaultModel = modelId;
		});
	}

	getSteeringMode(): "all" | "one-at-a-time" {
		return this.settings.steeringMode || "one-at-a-time";
	}

	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.updateGlobalSettings("steeringMode", (settings) => {
			settings.steeringMode = mode;
		});
	}

	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.settings.followUpMode || "one-at-a-time";
	}

	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.updateGlobalSettings("followUpMode", (settings) => {
			settings.followUpMode = mode;
		});
	}

	getTheme(): string | undefined {
		return this.settings.theme;
	}

	setTheme(theme: string): void {
		this.updateGlobalSettings("theme", (settings) => {
			settings.theme = theme;
		});
	}

	getDefaultThinkingLevel(): "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | undefined {
		return this.settings.defaultThinkingLevel;
	}

	setDefaultThinkingLevel(level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"): void {
		this.updateGlobalSettings("defaultThinkingLevel", (settings) => {
			settings.defaultThinkingLevel = level;
		});
	}

	/** A trusted project can select the global profile, but only global settings supply the Fast default. */
	getDefaultFastMode(): boolean {
		return this.globalEffectiveSettings.defaultFastMode === true;
	}

	setDefaultFastMode(enabled: boolean): void {
		if (this.globalSettingsLoadError) {
			throw new Error("Host global settings could not be loaded; repair them and reload");
		}
		// Keep this choice out of other saves' snapshots: a failed /fast must never be retried by an unrelated edit.
		const profile = this.activeProfile;
		const change = { defaultFastMode: enabled };
		const patch = profile ? { profiles: { [profile]: change } } : change;
		this.enqueueWrite("global", () => {
			this.writeSettings("global", (current) => deepMergeSettings(current, patch));
			this.globalSettings = deepMergeSettings(this.globalSettings, patch);
			this.mergeEffectiveSettings("save");
		});
	}

	getTransport(): TransportSetting {
		return this.settings.transport ?? "auto";
	}

	setTransport(transport: TransportSetting): void {
		this.updateGlobalSettings("transport", (settings) => {
			settings.transport = transport;
		});
	}

	getCompactionEnabled(): boolean {
		return this.settings.compaction?.enabled ?? true;
	}

	setCompactionEnabled(enabled: boolean): void {
		this.updateGlobalSettings(
			"compaction",
			(settings) => {
				if (!settings.compaction) {
					settings.compaction = {};
				}
				settings.compaction.enabled = enabled;
			},
			"enabled",
		);
	}

	getCompactionReserveTokens(): number {
		return this.settings.compaction?.reserveTokens ?? 16384;
	}

	getCompactionKeepRecentTokens(): number {
		return this.settings.compaction?.keepRecentTokens ?? 20000;
	}

	getCompactionThresholdTokens(modelReference: string): number {
		const thresholds = this.settings.compaction?.modelThresholds;
		const value = thresholds && Object.hasOwn(thresholds, modelReference) ? thresholds[modelReference] : undefined;
		return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
	}

	setCompactionThresholdTokens(modelReference: string, tokens: number): void {
		if (!Number.isSafeInteger(tokens) || tokens < 0) {
			throw new Error("Compaction threshold must be a non-negative safe integer (0 uses the default)");
		}
		let modifiedModels = this.modifiedCompactionThresholds.get(this.activeProfile);
		if (!modifiedModels) {
			modifiedModels = new Set();
			this.modifiedCompactionThresholds.set(this.activeProfile, modifiedModels);
		}
		modifiedModels.add(modelReference);
		this.updateGlobalSettings(
			"compaction",
			(settings) => {
				settings.compaction ??= {};
				settings.compaction.modelThresholds = {
					...settings.compaction.modelThresholds,
					[modelReference]: tokens,
				};
			},
			"modelThresholds",
		);
	}

	getCompactionSettings(model?: { provider: string; id: string }): {
		enabled: boolean;
		reserveTokens: number;
		keepRecentTokens: number;
		thresholdTokens?: number;
	} {
		return {
			enabled: this.getCompactionEnabled(),
			reserveTokens: this.getCompactionReserveTokens(),
			keepRecentTokens: this.getCompactionKeepRecentTokens(),
			...(model ? { thresholdTokens: this.getCompactionThresholdTokens(`${model.provider}/${model.id}`) } : {}),
		};
	}

	getBranchSummarySettings(): { reserveTokens: number; skipPrompt: boolean } {
		return {
			reserveTokens: this.settings.branchSummary?.reserveTokens ?? 16384,
			skipPrompt: this.settings.branchSummary?.skipPrompt ?? false,
		};
	}

	getBranchSummarySkipPrompt(): boolean {
		return this.settings.branchSummary?.skipPrompt ?? false;
	}

	getRetryEnabled(): boolean {
		return this.settings.retry?.enabled ?? true;
	}

	setRetryEnabled(enabled: boolean): void {
		this.updateGlobalSettings(
			"retry",
			(settings) => {
				if (!settings.retry) {
					settings.retry = {};
				}
				settings.retry.enabled = enabled;
			},
			"enabled",
		);
	}

	getRetrySettings(): { enabled: boolean; maxRetries: number; baseDelayMs: number } {
		return {
			enabled: this.getRetryEnabled(),
			maxRetries: this.settings.retry?.maxRetries ?? 6,
			baseDelayMs: this.settings.retry?.baseDelayMs ?? 2000,
		};
	}

	getHttpIdleTimeoutMs(): number {
		return parseTimeoutSetting(this.settings.httpIdleTimeoutMs, "httpIdleTimeoutMs") ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
	}

	getRemoteSettings(): RemoteSettings {
		return this.settings.remote ?? {};
	}

	setHttpIdleTimeoutMs(timeoutMs: number): void {
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new Error(`Invalid httpIdleTimeoutMs setting: ${String(timeoutMs)}`);
		}
		this.updateGlobalSettings("httpIdleTimeoutMs", (settings) => {
			settings.httpIdleTimeoutMs = Math.floor(timeoutMs);
		});
	}

	getProviderRetrySettings(): { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs: number } {
		return {
			timeoutMs: this.settings.retry?.provider?.timeoutMs,
			maxRetries: this.settings.retry?.provider?.maxRetries,
			maxRetryDelayMs: this.settings.retry?.provider?.maxRetryDelayMs ?? 60000,
		};
	}

	getToolArgumentLimits(): ToolArgumentLimits | undefined {
		const limits = this.settings.toolArgumentLimits;
		if (limits === undefined) return undefined;
		if (!isSettingsRecord(limits)) throw new Error("Invalid toolArgumentLimits setting: expected an object");
		return structuredClone(limits);
	}

	getWebSocketConnectTimeoutMs(): number | undefined {
		return parseTimeoutSetting(this.settings.websocketConnectTimeoutMs, "websocketConnectTimeoutMs");
	}

	getHideThinkingBlock(): boolean {
		return this.settings.hideThinkingBlock ?? false;
	}

	setHideThinkingBlock(hide: boolean): void {
		this.updateGlobalSettings("hideThinkingBlock", (settings) => {
			settings.hideThinkingBlock = hide;
		});
	}

	getShellPath(): string | undefined {
		return this.settings.shellPath;
	}

	setShellPath(path: string | undefined): void {
		this.updateGlobalSettings("shellPath", (settings) => {
			settings.shellPath = path;
		});
	}

	getQuietStartup(): boolean {
		return this.settings.quietStartup ?? false;
	}

	setQuietStartup(quiet: boolean): void {
		this.updateGlobalSettings("quietStartup", (settings) => {
			settings.quietStartup = quiet;
		});
	}

	getDefaultProjectTrust(): DefaultProjectTrust {
		const value = this.globalSettings.defaultProjectTrust;
		return value === "always" || value === "never" ? value : "ask";
	}

	setDefaultProjectTrust(defaultProjectTrust: DefaultProjectTrust): void {
		this.globalSettings.defaultProjectTrust = defaultProjectTrust;
		this.markModified("defaultProjectTrust");
		this.save();
	}

	/** The scratch root from global settings, when it names an absolute directory. */
	getScratchRoot(): string | undefined {
		const root = this.globalSettings.scratch?.root;
		if (typeof root !== "string" || root.trim() === "") return undefined;
		const normalized = normalizePath(root.trim());
		return isAbsolute(normalized) ? normalized : undefined;
	}

	/** Days an unused scratch directory is kept, from global settings. */
	getScratchRetentionDays(): number {
		const days = this.globalSettings.scratch?.retentionDays;
		return typeof days === "number" && Number.isFinite(days) && days >= 0 ? days : DEFAULT_SCRATCH_RETENTION_DAYS;
	}

	/** `remote.denyTools` as the global settings hold it, unvalidated: the daemon refuses to start on an invalid value. */
	getRemoteDenyTools(): unknown {
		return this.globalSettings.remote?.denyTools;
	}

	/** `remote.relay` as the global settings hold it. Throws for any other value: the daemon refuses to start on it. */
	getRemoteRelay(): RemoteSettings["relay"] {
		const relay: unknown = this.globalSettings.remote?.relay;
		if (relay === undefined || relay === "production" || relay === "testflight") return relay;
		throw new Error('invalid remote.relay setting: expected "production" or "testflight"');
	}

	/**
	 * The path of every `remote.allowTools` left in the global settings and their profiles, active or not and
	 * whatever its value. The setting is gone; the daemon gives phones no tools while one remains.
	 */
	getLeftoverRemoteAllowTools(): string[] {
		const profiles: unknown = this.globalSettings.profiles;
		const holders: Array<[path: string, settings: unknown]> = [["", this.globalSettings]];
		for (const [name, profile] of Object.entries(isSettingsRecord(profiles) ? profiles : {})) {
			holders.push([`profiles.${name}.`, profile]);
		}
		return holders
			.filter(
				([, settings]) =>
					isSettingsRecord(settings) &&
					isSettingsRecord(settings.remote) &&
					Object.hasOwn(settings.remote, "allowTools"),
			)
			.map(([path]) => `${path}remote.allowTools`);
	}

	getShellCommandPrefix(): string | undefined {
		return this.settings.shellCommandPrefix;
	}

	setShellCommandPrefix(prefix: string | undefined): void {
		this.updateGlobalSettings("shellCommandPrefix", (settings) => {
			settings.shellCommandPrefix = prefix;
		});
	}

	/** Whether every bash call must give a `description`: unless `requireBashDescription` is false. */
	getRequireBashDescription(): boolean {
		return this.settings.requireBashDescription !== false;
	}

	getNpmCommand(): string[] | undefined {
		return this.settings.npmCommand ? [...this.settings.npmCommand] : undefined;
	}

	setNpmCommand(command: string[] | undefined): void {
		this.updateGlobalSettings("npmCommand", (settings) => {
			settings.npmCommand = command ? [...command] : undefined;
		});
	}

	getCollapseChangelog(): boolean {
		return this.settings.collapseChangelog ?? false;
	}

	setCollapseChangelog(collapse: boolean): void {
		this.updateGlobalSettings("collapseChangelog", (settings) => {
			settings.collapseChangelog = collapse;
		});
	}

	getEnableInstallTelemetry(): boolean {
		return this.settings.enableInstallTelemetry ?? true;
	}

	setEnableInstallTelemetry(enabled: boolean): void {
		this.globalSettings.enableInstallTelemetry = enabled;
		this.markModified("enableInstallTelemetry");
		this.save();
	}

	getEnableAnalytics(): boolean {
		return this.settings.enableAnalytics ?? false;
	}

	getTrackingId(): string | undefined {
		return this.settings.trackingId;
	}

	/** Set the analytics opt-in preference; generates a tracking identifier on first opt-in */
	setEnableAnalytics(enabled: boolean): void {
		this.globalSettings.enableAnalytics = enabled;
		this.markModified("enableAnalytics");
		if (enabled) {
			if (!this.globalSettings.trackingId) this.globalSettings.trackingId = randomUUID();
			this.markModified("trackingId");
		}
		this.save();
	}

	getPackages(): PackageSource[] {
		return [...(this.settings.packages ?? [])];
	}

	setPackages(packages: PackageSource[]): void {
		this.updateGlobalSettings("packages", (settings) => {
			settings.packages = packages;
		});
	}

	setProjectPackages(packages: PackageSource[]): void {
		this.updateProjectSettings("packages", (settings) => {
			settings.packages = packages;
		});
	}

	getExtensionPaths(): string[] {
		return [...(this.settings.extensionPaths ?? [])];
	}

	setExtensionPaths(paths: string[]): void {
		this.updateGlobalSettings("extensionPaths", (settings) => {
			settings.extensionPaths = paths;
		});
	}

	setProjectExtensionPaths(paths: string[]): void {
		this.updateProjectSettings("extensionPaths", (settings) => {
			settings.extensionPaths = paths;
		});
	}

	/**
	 * The setting values `scope` stores for the extension `id`, unchecked: the
	 * global ones (with the active profile's), or a trusted project's. A
	 * `null` value is one a profile cleared.
	 */
	getExtensionSettings(id: string, scope: SettingsScope): Record<string, unknown> | undefined {
		const extensions = (scope === "global" ? this.globalEffectiveSettings : this.projectEffectiveSettings).extensions;
		if (!isSettingsRecord(extensions) || !Object.hasOwn(extensions, id)) return undefined;
		const entry: unknown = extensions[id];
		if (!isSettingsRecord(entry) || !Object.hasOwn(entry, "settings")) return undefined;
		return isSettingsRecord(entry.settings) ? structuredClone(entry.settings) : undefined;
	}

	private updateExtensionMember<K extends keyof ExtensionEntrySettings>(
		id: string,
		scope: SettingsScope,
		member: K,
		value: ExtensionEntrySettings[K],
	): void {
		if (this.getLoadError(scope)) {
			throw new Error(`Host ${scope} settings could not be loaded; repair them and reload`);
		}
		const update = (settings: Settings): void => {
			if (Array.isArray(settings.extensions)) {
				throw new Error('"extensions" holds a list of paths; rename it to "extensionPaths"');
			}
			const extensions = isSettingsRecord(settings.extensions) ? { ...settings.extensions } : {};
			const base = scope === "global" ? this.globalSettings : this.projectSettings;
			setExtensionMember(extensions, id, member, value, this.activeProfile ? base.extensions : undefined);
			settings.extensions = extensions;
		};
		if (scope === "project") this.updateProjectSettings("extensions", update, id, member);
		else this.updateGlobalSettings("extensions", update, id, member);
	}

	/**
	 * Replace what `scope` stores as the extension `id`'s settings; undefined
	 * clears them. `enabled` is kept. Values must be checked first. A project
	 * write needs a trusted project, and neither scope is written while its
	 * settings file failed to load.
	 */
	setExtensionSettings(
		id: string,
		scope: SettingsScope,
		values: Readonly<Record<string, string | boolean | number>> | undefined,
	): void {
		this.updateExtensionMember(id, scope, "settings", values);
	}

	/**
	 * Whether the extension `id` loads: what a trusted project stores for it,
	 * else what the global settings store; true when neither stores `enabled`.
	 */
	getExtensionEnabled(id: string): boolean {
		const extensions = this.settings.extensions;
		if (!isSettingsRecord(extensions) || !Object.hasOwn(extensions, id)) return true;
		const entry: unknown = extensions[id];
		return !(isSettingsRecord(entry) && entry.enabled === false);
	}

	/** What `scope` stores as `enabled` for the extension `id` (a trusted project's only), if anything. */
	getStoredExtensionEnabled(id: string, scope: SettingsScope): boolean | undefined {
		const extensions = (scope === "global" ? this.globalEffectiveSettings : this.projectEffectiveSettings).extensions;
		if (!isSettingsRecord(extensions) || !Object.hasOwn(extensions, id)) return undefined;
		const entry: unknown = extensions[id];
		return isSettingsRecord(entry) && typeof entry.enabled === "boolean" ? entry.enabled : undefined;
	}

	/**
	 * Store whether the extension `id` loads in `scope`; its settings are kept.
	 * A project write needs a trusted project, and neither scope is written
	 * while its settings file failed to load.
	 */
	setExtensionEnabled(id: string, scope: SettingsScope, enabled: boolean): void {
		this.updateExtensionMember(id, scope, "enabled", enabled);
	}

	/**
	 * The commands of the extension `id`, by registered name, that the user lets paired remote devices invoke though the
	 * extension did not mark them `remoteSafe`. Only the global settings (with the active profile's) grant this: a
	 * project's settings cannot widen what a remote device may run. An invalid list grants nothing.
	 */
	getExtensionRemoteSafeCommands(id: string): string[] {
		const extensions = this.globalEffectiveSettings.extensions;
		if (!isSettingsRecord(extensions) || !Object.hasOwn(extensions, id)) return [];
		const entry: unknown = extensions[id];
		const commands: unknown = isSettingsRecord(entry) ? entry.remoteSafeCommands : undefined;
		return isRemoteSafeCommandList(commands) ? [...commands] : [];
	}

	/**
	 * Replace the commands of the extension `id` that paired remote devices may invoke though it did not mark them
	 * `remoteSafe`, in the global settings (the active profile's, when one is). Its other settings are kept. Not
	 * written while the global settings file failed to load.
	 */
	setExtensionRemoteSafeCommands(id: string, commands: readonly string[]): void {
		// A profile's empty list overrides the base list, allowing no commands.
		const next = commands.length || this.activeProfile ? [...new Set(commands)] : undefined;
		this.updateExtensionMember(id, "global", "remoteSafeCommands", next);
	}

	/** Changes whenever any extension's stored settings (or `enabled`) change in effect. */
	getExtensionSettingsRevision(): number {
		return this.extensionSettingsRevision;
	}

	/** Observe changes to the extensions' stored settings; saves notify once they are durable. */
	subscribeExtensionSettings(listener: () => void): () => void {
		this.extensionSettingsListeners.add(listener);
		return () => this.extensionSettingsListeners.delete(listener);
	}

	getSkillPaths(): string[] {
		return [...(this.settings.skills ?? [])];
	}

	setSkillPaths(paths: string[]): void {
		this.updateGlobalSettings("skills", (settings) => {
			settings.skills = paths;
		});
	}

	setProjectSkillPaths(paths: string[]): void {
		this.updateProjectSettings("skills", (settings) => {
			settings.skills = paths;
		});
	}

	getPromptTemplatePaths(): string[] {
		return [...(this.settings.prompts ?? [])];
	}

	setPromptTemplatePaths(paths: string[]): void {
		this.updateGlobalSettings("prompts", (settings) => {
			settings.prompts = paths;
		});
	}

	setProjectPromptTemplatePaths(paths: string[]): void {
		this.updateProjectSettings("prompts", (settings) => {
			settings.prompts = paths;
		});
	}

	getThemePaths(): string[] {
		return [...(this.settings.themes ?? [])];
	}

	setThemePaths(paths: string[]): void {
		this.updateGlobalSettings("themes", (settings) => {
			settings.themes = paths;
		});
	}

	setProjectThemePaths(paths: string[]): void {
		this.updateProjectSettings("themes", (settings) => {
			settings.themes = paths;
		});
	}

	getEnableSkillCommands(): boolean {
		return this.settings.enableSkillCommands ?? true;
	}

	setEnableSkillCommands(enabled: boolean): void {
		this.updateGlobalSettings("enableSkillCommands", (settings) => {
			settings.enableSkillCommands = enabled;
		});
	}

	getThinkingBudgets(): ThinkingBudgetsSettings | undefined {
		return this.settings.thinkingBudgets;
	}

	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? true;
	}

	setShowImages(show: boolean): void {
		this.updateGlobalSettings(
			"terminal",
			(settings) => {
				if (!settings.terminal) {
					settings.terminal = {};
				}
				settings.terminal.showImages = show;
			},
			"showImages",
		);
	}

	getImageWidthCells(): number {
		const width = this.settings.terminal?.imageWidthCells;
		if (typeof width !== "number" || !Number.isFinite(width)) {
			return 60;
		}
		return Math.max(1, Math.floor(width));
	}

	setImageWidthCells(width: number): void {
		this.updateGlobalSettings(
			"terminal",
			(settings) => {
				if (!settings.terminal) {
					settings.terminal = {};
				}
				settings.terminal.imageWidthCells = Math.max(1, Math.floor(width));
			},
			"imageWidthCells",
		);
	}

	getClearOnShrink(): boolean {
		// Settings takes precedence, then env var, then default false
		if (this.settings.terminal?.clearOnShrink !== undefined) {
			return this.settings.terminal.clearOnShrink;
		}
		return process.env.VOLT_CLEAR_ON_SHRINK === "1";
	}

	setClearOnShrink(enabled: boolean): void {
		this.updateGlobalSettings(
			"terminal",
			(settings) => {
				if (!settings.terminal) {
					settings.terminal = {};
				}
				settings.terminal.clearOnShrink = enabled;
			},
			"clearOnShrink",
		);
	}

	getScrollbackReplayLines(): number {
		const lines = this.settings.terminal?.scrollbackReplayLines;
		return typeof lines === "number" && Number.isFinite(lines) ? Math.max(1, Math.floor(lines)) : 3000;
	}

	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? false;
	}

	setShowTerminalProgress(enabled: boolean): void {
		this.updateGlobalSettings(
			"terminal",
			(settings) => {
				if (!settings.terminal) {
					settings.terminal = {};
				}
				settings.terminal.showTerminalProgress = enabled;
			},
			"showTerminalProgress",
		);
	}

	getProgramStatus(): boolean {
		return this.settings.terminal?.programStatus ?? true;
	}

	setProgramStatus(enabled: boolean): void {
		this.updateGlobalSettings(
			"terminal",
			(settings) => {
				if (!settings.terminal) {
					settings.terminal = {};
				}
				settings.terminal.programStatus = enabled;
			},
			"programStatus",
		);
	}

	getReportWorkingDirectory(): boolean {
		return this.settings.terminal?.reportWorkingDirectory ?? true;
	}

	setReportWorkingDirectory(enabled: boolean): void {
		this.updateGlobalSettings(
			"terminal",
			(settings) => {
				if (!settings.terminal) {
					settings.terminal = {};
				}
				settings.terminal.reportWorkingDirectory = enabled;
			},
			"reportWorkingDirectory",
		);
	}

	/** The retention requests ask for: `"long"` only when the settings say so; a missing or invalid value is `"short"`. */
	getPromptCacheRetention(): "short" | "long" {
		return this.settings.promptCache?.retention === "long" ? "long" : "short";
	}

	getPromptCacheKeepAlive(): PromptCacheKeepAliveConfig {
		const settings = this.settings.promptCache;
		const minutes = settings?.keepAliveIdleMinutes;
		const idleMinutes =
			typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 0
				? minutes
				: DEFAULT_PROMPT_CACHE_KEEPALIVE_IDLE_MINUTES;
		return { enabled: settings?.keepAlive !== false, idleWindowMs: Math.round(idleMinutes * 60_000) };
	}

	/** `"off"` disables keepalive; a number of minutes enables it with that idle window. */
	setPromptCacheKeepAlive(mode: "off" | number): void {
		this.updateGlobalSettingsFields(
			[
				{ field: "promptCache", nestedKey: "keepAlive" },
				{ field: "promptCache", nestedKey: "keepAliveIdleMinutes" },
			],
			(settings) => {
				if (!settings.promptCache) settings.promptCache = {};
				settings.promptCache.keepAlive = mode !== "off";
				if (mode !== "off") settings.promptCache.keepAliveIdleMinutes = mode;
			},
		);
	}

	getTurnDoneAlert(): TurnDoneAlert {
		const mode = this.settings.terminal?.turnDoneAlert;
		return mode === "bell" || mode === "notify" ? mode : "off";
	}

	getContextWarningTokens(): number {
		const threshold = this.settings.warnings?.contextTokens;
		if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0) {
			return DEFAULT_CONTEXT_WARNING_TOKENS;
		}
		return Math.floor(threshold);
	}

	setTurnDoneAlert(mode: TurnDoneAlert): void {
		this.updateGlobalSettings(
			"terminal",
			(settings) => {
				if (!settings.terminal) {
					settings.terminal = {};
				}
				settings.terminal.turnDoneAlert = mode;
			},
			"turnDoneAlert",
		);
	}

	getTuiMode(): TuiMode {
		return this.settings.tuiMode === "fullscreen" ? "fullscreen" : "regular";
	}

	setTuiMode(mode: TuiMode): void {
		this.updateGlobalSettings("tuiMode", (settings) => {
			settings.tuiMode = mode;
		});
	}

	getFullscreenExitOutput(): FullscreenExitOutput {
		return this.settings.fullscreenExitOutput === "resume-hint" ? "resume-hint" : "transcript";
	}

	setFullscreenExitOutput(output: FullscreenExitOutput): void {
		this.updateGlobalSettings("fullscreenExitOutput", (settings) => {
			settings.fullscreenExitOutput = output;
		});
	}

	getFullscreenScrollbar(): ScrollViewScrollbar {
		const mode = this.settings.fullscreenScrollbar;
		return mode === "always" || mode === "hidden" ? mode : "auto";
	}

	setFullscreenScrollbar(mode: ScrollViewScrollbar): void {
		this.updateGlobalSettings("fullscreenScrollbar", (settings) => {
			settings.fullscreenScrollbar = mode;
		});
	}

	getCollapseFinishedTurns(): boolean {
		return this.settings.collapseFinishedTurns ?? true;
	}

	setCollapseFinishedTurns(collapse: boolean): void {
		this.updateGlobalSettings("collapseFinishedTurns", (settings) => {
			settings.collapseFinishedTurns = collapse;
		});
	}

	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? true;
	}

	setImageAutoResize(enabled: boolean): void {
		this.updateGlobalSettings(
			"images",
			(settings) => {
				if (!settings.images) {
					settings.images = {};
				}
				settings.images.autoResize = enabled;
			},
			"autoResize",
		);
	}

	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? false;
	}

	setBlockImages(blocked: boolean): void {
		this.updateGlobalSettings(
			"images",
			(settings) => {
				if (!settings.images) {
					settings.images = {};
				}
				settings.images.blockImages = blocked;
			},
			"blockImages",
		);
	}

	getEnabledModels(): string[] | undefined {
		return this.settings.enabledModels;
	}

	getReviewModel(): string | undefined {
		return this.settings.reviewModel;
	}

	setReviewModel(modelReference: string | undefined): void {
		this.updateGlobalSettings("reviewModel", (settings) => {
			settings.reviewModel = modelReference;
		});
	}

	getReviewVerifierModel(): string | undefined {
		return this.settings.reviewVerifierModel;
	}

	setReviewVerifierModel(modelReference: string | undefined): void {
		this.updateGlobalSettings("reviewVerifierModel", (settings) => {
			settings.reviewVerifierModel = modelReference;
		});
	}

	getReviewEngine(): string | undefined {
		const engine = this.settings.reviewEngine;
		return typeof engine === "string" && engine.trim() !== "" ? engine.trim() : undefined;
	}

	setReviewEngine(engine: string | undefined): void {
		this.updateGlobalSettings("reviewEngine", (settings) => {
			settings.reviewEngine = engine?.trim() || undefined;
		});
	}

	/**
	 * The options the `/review` launcher last started a review on `engine` with (`standard` for the built-in review),
	 * where they differed from their defaults: the form opens with them. Values that are not text, booleans, or
	 * finite numbers are left out.
	 */
	getReviewLastOptions(engine: string): Record<string, string | boolean | number> {
		const all = this.settings.reviewLastOptions;
		const entry = isSettingsRecord(all) && Object.hasOwn(all, engine) ? all[engine] : undefined;
		const values: Record<string, string | boolean | number> = {};
		if (!isSettingsRecord(entry)) return values;
		for (const [name, value] of Object.entries(entry)) {
			if (typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) {
				defineOwnEnumerableProperty(values, name, value);
			}
		}
		return values;
	}

	/** Remember the options the launcher started a review on `engine` with; none forgets the engine's. */
	setReviewLastOptions(engine: string, values: Readonly<Record<string, string | boolean | number>>): void {
		this.updateGlobalSettings(
			"reviewLastOptions",
			(settings) => {
				const all: Record<string, Record<string, string | boolean | number>> = isSettingsRecord(
					settings.reviewLastOptions,
				)
					? { ...settings.reviewLastOptions }
					: {};
				defineOwnEnumerableProperty(all, engine, Object.keys(values).length === 0 ? undefined : { ...values });
				settings.reviewLastOptions = all;
			},
			engine,
		);
	}

	getReviewTools(): string[] | undefined {
		const tools = this.settings.reviewTools;
		if (!Array.isArray(tools)) {
			return undefined;
		}
		const normalized = tools.map((tool) => tool.trim()).filter(Boolean);
		return normalized.length > 0 ? [...new Set(normalized)] : undefined;
	}

	/**
	 * The `reviewSetup` setting: the shell command a review with auxiliary tools runs in each checkout they run in,
	 * and how long it may run. Undefined when it is unset or names no command; a timeout out of bounds is left out.
	 */
	getReviewSetup(): ReviewSetupSettings | undefined {
		const setup = this.settings.reviewSetup;
		if (typeof setup !== "object" || setup === null) return undefined;
		const command = typeof setup.command === "string" ? setup.command.trim() : "";
		if (command.length === 0 || command.length > REVIEW_SETUP_COMMAND_MAX_CHARS) return undefined;
		const { timeoutMs } = setup;
		const bounded =
			typeof timeoutMs === "number" &&
			Number.isSafeInteger(timeoutMs) &&
			timeoutMs >= 1 &&
			timeoutMs <= REVIEW_SETUP_TIMEOUT_MAX_MS;
		return { command, ...(bounded ? { timeoutMs } : {}) };
	}

	setReviewTools(toolNames: string[] | undefined): void {
		this.updateGlobalSettings("reviewTools", (settings) => {
			const normalized = toolNames?.map((tool) => tool.trim()).filter(Boolean) ?? [];
			settings.reviewTools = normalized.length > 0 ? [...new Set(normalized)] : undefined;
		});
	}

	setEnabledModels(patterns: string[] | undefined): void {
		this.updateGlobalSettings("enabledModels", (settings) => {
			settings.enabledModels = patterns;
		});
	}

	getDoubleEscapeAction(): "fork" | "tree" | "none" {
		return this.settings.doubleEscapeAction ?? "tree";
	}

	setDoubleEscapeAction(action: "fork" | "tree" | "none"): void {
		this.updateGlobalSettings("doubleEscapeAction", (settings) => {
			settings.doubleEscapeAction = action;
		});
	}

	getTreeFilterMode(): "default" | "no-tools" | "user-only" | "labeled-only" | "all" {
		const mode = this.settings.treeFilterMode;
		const valid = ["default", "no-tools", "user-only", "labeled-only", "all"];
		return mode && valid.includes(mode) ? mode : "default";
	}

	setTreeFilterMode(mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all"): void {
		this.updateGlobalSettings("treeFilterMode", (settings) => {
			settings.treeFilterMode = mode;
		});
	}

	getShowHardwareCursor(): boolean {
		return this.settings.showHardwareCursor ?? process.env.VOLT_HARDWARE_CURSOR === "1";
	}

	setShowHardwareCursor(enabled: boolean): void {
		this.updateGlobalSettings("showHardwareCursor", (settings) => {
			settings.showHardwareCursor = enabled;
		});
	}

	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? 0;
	}

	setEditorPaddingX(padding: number): void {
		this.updateGlobalSettings("editorPaddingX", (settings) => {
			settings.editorPaddingX = Math.max(0, Math.min(3, Math.floor(padding)));
		});
	}

	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? 5;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.updateGlobalSettings("autocompleteMaxVisible", (settings) => {
			settings.autocompleteMaxVisible = Math.max(3, Math.min(20, Math.floor(maxVisible)));
		});
	}

	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? "  ";
	}

	/** Whether `run_code` joins a conversation's default active tools: only when `codeMode.enabled` is true. */
	getCodeModeEnabled(): boolean {
		return this.settings.codeMode?.enabled === true;
	}

	getLspSettings(): LspSettings | undefined {
		return this.settings.lsp ? structuredClone(this.settings.lsp) : undefined;
	}

	getWarnings(): WarningSettings {
		return { ...(this.settings.warnings ?? {}) };
	}

	setWarnings(warnings: WarningSettings): void {
		this.updateGlobalSettings("warnings", (settings) => {
			settings.warnings = { ...warnings };
		});
	}
}
