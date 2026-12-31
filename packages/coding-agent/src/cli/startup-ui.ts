import type { HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";
import { ProcessTerminal, setKeybindings, type TUI, TuiMainScreen } from "@hansjm10/volt-tui";
import {
	answerHostPrompt,
	type HostPromptDialogOptions,
	type HostPromptDialogs,
	type HostPromptOutcome,
} from "../client/host-prompt.ts";
import { APP_NAME, CONFIG_DIR_NAME, ENV_AGENT_DIR, getAgentDir, PACKAGE_NAME } from "../config.ts";
import { areExperimentalFeaturesEnabled } from "../core/experimental.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import {
	rememberSetupQuestions,
	type SettingsManager,
	settleSettingsWrites,
	type TuiMode,
} from "../core/settings-manager.ts";
import { detectTerminalBackgroundTheme, initTheme, setTheme } from "../core/theme/runtime.ts";
import { ExtensionInputComponent } from "../modes/interactive/components/extension-input.ts";
import { ExtensionSelectorComponent } from "../modes/interactive/components/extension-selector.ts";
import {
	FirstTimeSetupComponent,
	type FirstTimeSetupResult,
	type SetupStep,
} from "../modes/interactive/components/first-time-setup.ts";
import { terminalView } from "../modes/interactive/terminal-view.ts";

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
	const ui = new TuiMainScreen(
		terminalView()?.terminal ?? new ProcessTerminal(),
		settingsManager.getShowHardwareCursor(),
		getAgentDir(),
	);
	ui.setClearOnShrink(settingsManager.getClearOnShrink());
	return ui;
}

async function clearStartupTui(ui: TUI): Promise<void> {
	ui.clear();
	ui.requestRender();
	await new Promise((resolve) => setTimeout(resolve, 25));
}

/** Only offer setup in the official distribution using the default agent directory. */
export function supportsFirstTimeSetup(): boolean {
	return (
		!process.env[ENV_AGENT_DIR] &&
		isOfficialDistribution({
			packageName: PACKAGE_NAME,
			appName: APP_NAME,
			configDirName: CONFIG_DIR_NAME,
		})
	);
}

/** Use stable setting names, not a version or position. A saved preference also counts on upgrades. */
export function pendingSetupSteps(settingsManager: SettingsManager, tuiModeOverride?: TuiMode): SetupStep[] {
	if (settingsManager.getLoadError("global")) return [];
	const settings = settingsManager.getGlobalEffectiveSettings();
	const steps: SetupStep[] = ["theme"];
	if (tuiModeOverride === undefined) steps.push("tuiMode");
	if (areExperimentalFeaturesEnabled()) steps.push("enableAnalytics");
	return steps.filter((step) => settings.setupQuestionsAsked?.[step] !== true && settings[step] === undefined);
}

/**
 * The terminal before the interactive TUI starts. Each prompt shows in a TUI
 * of its own that holds the terminal (raw mode, input) only while it shows,
 * and one starts only once the last one stopped. A prompt shows until the
 * user answers or cancels it, its timeout passes (a cancel), its signal
 * aborts, a newer prompt replaces it, or `dispose` ends it (all three a
 * dismissal). Await `dispose` before anything else takes the terminal.
 */
export class StartupTerminal implements HostPromptDialogs {
	private readonly settingsManager: SettingsManager;
	/** Ends the prompt shown, if any. */
	private closeShown: (() => void) | undefined;
	/** Settles once the last prompt's TUI stopped. */
	private stopped: Promise<void> = Promise.resolve();
	private disposed = false;

	constructor(settingsManager: SettingsManager) {
		this.settingsManager = settingsManager;
	}

	select(
		title: string,
		labels: readonly string[],
		promptOptions: HostPromptDialogOptions = {},
	): Promise<HostPromptOutcome> {
		return this.show(
			(ui, settle) =>
				new ExtensionSelectorComponent(
					title,
					[...labels],
					(value) => settle({ kind: "answered", value }),
					() => settle({ kind: "cancelled" }),
					{ tui: ui, ...(promptOptions.timeout === undefined ? {} : { timeout: promptOptions.timeout }) },
				),
			promptOptions.signal,
		);
	}

	input(
		title: string,
		placeholder?: string,
		promptOptions: HostPromptDialogOptions & { readonly secret?: boolean } = {},
	): Promise<HostPromptOutcome> {
		return this.show(
			(ui, settle) =>
				new ExtensionInputComponent(
					title,
					placeholder,
					(value) => settle({ kind: "answered", value }),
					() => settle({ kind: "cancelled" }),
					{
						tui: ui,
						secret: promptOptions.secret === true,
						...(promptOptions.timeout === undefined ? {} : { timeout: promptOptions.timeout }),
					},
				),
			promptOptions.signal,
		);
	}

	/** End the prompt shown and resolve once the terminal is free; later prompts are dismissed at once. */
	async dispose(): Promise<void> {
		this.disposed = true;
		this.closeShown?.();
		await this.stopped;
	}

	private async show(
		create: (
			ui: TUI,
			settle: (outcome: HostPromptOutcome) => void,
		) => ExtensionSelectorComponent | ExtensionInputComponent,
		signal: AbortSignal | undefined,
	): Promise<HostPromptOutcome> {
		// Replace the prompt shown, and wait for its TUI (and any other prompt's) to give the terminal back.
		for (;;) {
			this.closeShown?.();
			const stopped = this.stopped;
			await stopped;
			if (this.stopped === stopped && this.closeShown === undefined) break;
		}
		const disconnected = terminalView()?.disconnected;
		if (disconnected) signal = signal ? AbortSignal.any([disconnected, signal]) : disconnected;
		if (this.disposed || signal?.aborted) return { kind: "dismissed" };
		return new Promise((resolve) => {
			const ui = createStartupTui(this.settingsManager);
			let settled = false;
			const settle = (outcome: HostPromptOutcome): void => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", close);
				this.closeShown = undefined;
				component.dispose();
				this.stopped = clearStartupTui(ui).then(() => ui.stop());
				resolve(outcome);
			};
			const close = (): void => settle({ kind: "dismissed" });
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
		return startupSelection(
			options,
			await terminal.select(
				title,
				options.map((option) => option.label),
			),
		);
	} finally {
		await terminal.dispose();
	}
}

/** The value of the option a selector's `outcome` picked by its label, if it picked one. */
export function startupSelection<T>(
	options: ReadonlyArray<{ label: string; value: T }>,
	outcome: HostPromptOutcome,
): T | undefined {
	return outcome.kind === "answered" ? options.find((option) => option.label === outcome.value)?.value : undefined;
}

/**
 * Show one host prompt on the terminal, before the interactive TUI starts
 * (an in-process command's project trust prompt): answered as every
 * terminal client answers it (`answerHostPrompt`); resolves once the
 * terminal is free.
 */
export async function showStartupHostPrompt(
	settingsManager: SettingsManager,
	request: HostPromptRequest,
	signal?: AbortSignal,
): Promise<HostResponse | undefined> {
	const terminal = new StartupTerminal(settingsManager);
	try {
		return await answerHostPrompt(terminal, request, signal);
	} finally {
		await terminal.dispose();
	}
}

/** Only an explicit skip or a successful save retires the questions offered in this run. */
export async function showFirstTimeSetup(settingsManager: SettingsManager, steps: readonly SetupStep[]): Promise<void> {
	if (steps.length === 0) return;
	return new Promise((resolve) => {
		const ui = createStartupTui(settingsManager);

		const disconnected = terminalView()?.disconnected;
		const cancel = () => finish(undefined);
		let settled = false;
		const finish = (result: FirstTimeSetupResult | undefined) => {
			if (settled) return;
			settled = true;
			disconnected?.removeEventListener("abort", cancel);
			const writes: Array<() => void> = [];
			if (result) {
				const { theme, tuiMode, enableAnalytics } = result;
				if (theme !== undefined) writes.push(() => settingsManager.setTheme(theme));
				if (tuiMode !== undefined) writes.push(() => settingsManager.setTuiMode(tuiMode));
				if (enableAnalytics !== undefined) writes.push(() => settingsManager.setEnableAnalytics(enableAnalytics));
			}
			resolve(
				settleSettingsWrites(settingsManager, writes)
					.then(async () => {
						if (!result) return;
						rememberSetupQuestions(settingsManager, steps);
						await settingsManager.flush();
					})
					.finally(async () => {
						await clearStartupTui(ui);
						ui.stop();
					}),
			);
		};

		const showSetup = async () => {
			if (disconnected?.aborted) return resolve();
			disconnected?.addEventListener("abort", cancel, { once: true });
			ui.start();
			const detection = steps.includes("theme")
				? await detectTerminalBackgroundTheme({ ui, timeoutMs: 100 })
				: undefined;
			if (settled) return;
			if (detection) setTheme(detection.theme);
			const component = new FirstTimeSetupComponent({
				detectedTheme: detection?.theme,
				steps,
				onThemePreview: (themeName) => {
					setTheme(themeName);
					ui.requestRender();
				},
				onSubmit: finish,
				onCancel: () => finish({}),
			});
			ui.addChild(component);
			ui.setFocus(component);
			ui.requestRender();
		};

		void showSetup();
	});
}
