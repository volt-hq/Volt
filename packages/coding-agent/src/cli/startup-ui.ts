import { ProcessTerminal, setKeybindings, type TUI, TuiMainScreen } from "@hansjm10/volt-tui";
import { existsSync } from "fs";
import { APP_NAME, CONFIG_DIR_NAME, ENV_AGENT_DIR, getSettingsPath, PACKAGE_NAME } from "../config.ts";
import { areExperimentalFeaturesEnabled } from "../core/experimental.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import { detectTerminalBackgroundTheme, initTheme, setTheme } from "../core/theme/runtime.ts";
import { ExtensionInputComponent } from "../modes/interactive/components/extension-input.ts";
import { ExtensionSelectorComponent } from "../modes/interactive/components/extension-selector.ts";
import {
	FirstTimeSetupComponent,
	type FirstTimeSetupResult,
} from "../modes/interactive/components/first-time-setup.ts";

const OFFICIAL_PACKAGE_NAME = "@hansjm10/volt-coding-agent";
const OFFICIAL_APP_NAME = "volt";
const OFFICIAL_CONFIG_DIR_NAME = ".volt";

interface DistributionMetadata {
	packageName: string;
	appName: string;
	configDirName: string;
}

function isOfficialDistribution({ packageName, appName, configDirName }: DistributionMetadata): boolean {
	return (
		packageName === OFFICIAL_PACKAGE_NAME &&
		appName === OFFICIAL_APP_NAME &&
		configDirName === OFFICIAL_CONFIG_DIR_NAME
	);
}

function createStartupTui(settingsManager: SettingsManager): TUI {
	initTheme(settingsManager.getTheme());
	setKeybindings(KeybindingsManager.create());
	const ui = new TuiMainScreen(new ProcessTerminal(), settingsManager.getShowHardwareCursor());
	ui.setClearOnShrink(settingsManager.getClearOnShrink());
	return ui;
}

async function clearStartupTui(ui: TUI): Promise<void> {
	ui.clear();
	ui.requestRender();
	await new Promise((resolve) => setTimeout(resolve, 25));
}

/**
 * First-time setup runs when all of these hold:
 * - this is the official Volt distribution (not a fork/rebrand)
 * - experimental features are enabled (VOLT_EXPERIMENTAL=1)
 * - the default agent directory is used (no custom agent dir override)
 * - setup was not completed before (settings.json does not exist)
 */
export function shouldRunFirstTimeSetup(settingsPath: string = getSettingsPath()): boolean {
	if (
		!isOfficialDistribution({
			packageName: PACKAGE_NAME,
			appName: APP_NAME,
			configDirName: CONFIG_DIR_NAME,
		})
	) {
		return false;
	}
	if (!areExperimentalFeaturesEnabled()) {
		return false;
	}
	if (process.env[ENV_AGENT_DIR]) {
		return false;
	}
	return !existsSync(settingsPath);
}

/** What ends a startup prompt besides the user's answer: its `signal` aborting, or `timeout` milliseconds passing. */
export interface StartupPromptOptions {
	readonly signal?: AbortSignal;
	readonly timeout?: number;
}

/**
 * The terminal before the interactive TUI starts. Each prompt shows in a TUI
 * of its own that holds the terminal (raw mode, input) only while it shows,
 * and one starts only once the last one stopped. A prompt shows until the
 * user answers or cancels it, its timeout passes, its signal aborts, a newer
 * prompt replaces it, or `dispose` ends it; all but an answer resolve
 * undefined. Await `dispose` before anything else takes the terminal.
 */
export class StartupTerminal {
	private readonly settingsManager: SettingsManager;
	/** Ends the prompt shown, if any. */
	private closeShown: (() => void) | undefined;
	/** Settles once the last prompt's TUI stopped. */
	private stopped: Promise<void> = Promise.resolve();
	private disposed = false;

	constructor(settingsManager: SettingsManager) {
		this.settingsManager = settingsManager;
	}

	select<T>(
		title: string,
		options: ReadonlyArray<{ label: string; value: T }>,
		promptOptions: StartupPromptOptions = {},
	): Promise<T | undefined> {
		return this.show<T>(
			(ui, settle) =>
				new ExtensionSelectorComponent(
					title,
					options.map((option) => option.label),
					(label) => settle(options.find((option) => option.label === label)?.value),
					() => settle(undefined),
					{ tui: ui, ...(promptOptions.timeout === undefined ? {} : { timeout: promptOptions.timeout }) },
				),
			promptOptions.signal,
		);
	}

	input(title: string, placeholder?: string, promptOptions: StartupPromptOptions = {}): Promise<string | undefined> {
		return this.show<string>(
			(ui, settle) =>
				new ExtensionInputComponent(
					title,
					placeholder,
					(value) => settle(value),
					() => settle(undefined),
					{ tui: ui, ...(promptOptions.timeout === undefined ? {} : { timeout: promptOptions.timeout }) },
				),
			promptOptions.signal,
		);
	}

	/** End the prompt shown and resolve once the terminal is free; later prompts resolve undefined at once. */
	async dispose(): Promise<void> {
		this.disposed = true;
		this.closeShown?.();
		await this.stopped;
	}

	private async show<T>(
		create: (ui: TUI, settle: (value: T | undefined) => void) => ExtensionSelectorComponent | ExtensionInputComponent,
		signal: AbortSignal | undefined,
	): Promise<T | undefined> {
		// Replace the prompt shown, and wait for its TUI (and any other prompt's) to give the terminal back.
		for (;;) {
			this.closeShown?.();
			const stopped = this.stopped;
			await stopped;
			if (this.stopped === stopped && this.closeShown === undefined) break;
		}
		if (this.disposed || signal?.aborted) return undefined;
		return new Promise((resolve) => {
			const ui = createStartupTui(this.settingsManager);
			let settled = false;
			const settle = (value: T | undefined): void => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", close);
				this.closeShown = undefined;
				component.dispose();
				this.stopped = clearStartupTui(ui).then(() => ui.stop());
				resolve(value);
			};
			const close = (): void => settle(undefined);
			const component = create(ui, settle);
			this.closeShown = close;
			signal?.addEventListener("abort", close, { once: true });
			ui.addChild(component);
			ui.setFocus(component);
			ui.start();
		});
	}
}

/** Show one selector on the terminal, before the interactive TUI starts; resolves once the terminal is free. */
export async function showStartupSelector<T>(
	settingsManager: SettingsManager,
	title: string,
	options: Array<{ label: string; value: T }>,
): Promise<T | undefined> {
	const terminal = new StartupTerminal(settingsManager);
	try {
		return await terminal.select(title, options);
	} finally {
		await terminal.dispose();
	}
}

/** Show the first-time setup dialog and persist the result */
export async function showFirstTimeSetup(settingsManager: SettingsManager): Promise<void> {
	return new Promise((resolve) => {
		const ui = createStartupTui(settingsManager);

		let settled = false;
		const finish = async (result: FirstTimeSetupResult | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			if (result) {
				settingsManager.setTheme(result.theme);
				settingsManager.setEnableAnalytics(result.shareAnalytics);
				await settingsManager.flush();
			}
			await clearStartupTui(ui);
			ui.stop();
			resolve();
		};

		const showSetup = async () => {
			ui.start();
			const detection = await detectTerminalBackgroundTheme({ ui, timeoutMs: 100 });
			setTheme(detection.theme);
			const component = new FirstTimeSetupComponent({
				detectedTheme: detection.theme,
				onThemePreview: (themeName) => {
					setTheme(themeName);
					ui.requestRender();
				},
				onSubmit: (result) => void finish(result),
				onCancel: () => void finish(undefined),
			});
			ui.addChild(component);
			ui.setFocus(component);
			ui.requestRender();
		};

		void showSetup();
	});
}

/** Show one text input on the terminal, before the interactive TUI starts; resolves once the terminal is free. */
export async function showStartupInput(
	settingsManager: SettingsManager,
	title: string,
	placeholder?: string,
): Promise<string | undefined> {
	const terminal = new StartupTerminal(settingsManager);
	try {
		return await terminal.input(title, placeholder);
	} finally {
		await terminal.dispose();
	}
}
