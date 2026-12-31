import { Container, getKeybindings, Spacer, Text, type TuiMode } from "@hansjm10/volt-tui";
import { APP_NAME } from "../../../config.ts";
import { type TerminalTheme, theme } from "../../../core/theme/runtime.ts";
import { renderCompactVoltMark } from "./art/volt-bolt.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, rawKeyHint } from "./keybinding-hints.ts";

export interface FirstTimeSetupResult {
	theme?: TerminalTheme;
	tuiMode?: TuiMode;
	enableAnalytics?: boolean;
}

export interface FirstTimeSetupOptions {
	detectedTheme: TerminalTheme | undefined;
	steps: readonly SetupStep[];
	onThemePreview: (themeName: TerminalTheme) => void;
	onSubmit: (result: FirstTimeSetupResult) => void;
	onCancel: () => void;
}

const THEME_OPTIONS: Array<{ value: TerminalTheme; label: string }> = [
	{ value: "dark", label: "Dark" },
	{ value: "light", label: "Light" },
];

const TUI_MODE_OPTIONS: Array<{ value: TuiMode; label: string }> = [
	{ value: "fullscreen", label: "Fullscreen (Recommended)" },
	{ value: "regular", label: "Regular" },
];

const ANALYTICS_OPTIONS: Array<{ value: boolean; label: string }> = [
	{ value: true, label: "Share anonymous usage data" },
	{ value: false, label: "Don't share" },
];

const choices = { theme: THEME_OPTIONS, tuiMode: TUI_MODE_OPTIONS, enableAnalytics: ANALYTICS_OPTIONS };
export type SetupStep = keyof typeof choices;

export class FirstTimeSetupComponent extends Container {
	private readonly selected = { theme: 0, tuiMode: 0, enableAnalytics: 0 };
	private stepIndex = 0;
	private readonly options: FirstTimeSetupOptions;

	constructor(options: FirstTimeSetupOptions) {
		super();
		this.options = options;
		this.selected.theme = Math.max(
			0,
			THEME_OPTIONS.findIndex((option) => option.value === options.detectedTheme),
		);
		this.update();
	}

	// Rebuild the whole dialog on every change so theme previews recolor all text.
	private update(): void {
		this.clear();
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(new Text(renderCompactVoltMark().join("\n"), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(theme.fg("accent", theme.bold(`Welcome to ${APP_NAME}, the minimal coding agent.`)), 1, 0),
		);
		this.addChild(new Spacer(1));

		const step = this.options.steps[this.stepIndex];
		if (step === "theme") {
			this.addChild(new Text(theme.fg("text", "Pick a theme."), 1, 0));
			this.addChild(new Text(theme.fg("muted", `Detected system appearance: ${this.options.detectedTheme}`), 1, 0));
		} else if (step === "tuiMode") {
			this.addChild(new Text(theme.fg("text", "Choose your TUI mode."), 1, 0));
			this.addChild(
				new Text(
					theme.fg(
						"muted",
						"Fullscreen keeps the editor visible while you scroll.\nRegular uses your terminal's scrollback. Switch anytime in /settings.",
					),
					1,
					0,
				),
			);
		} else {
			this.addChild(new Text(theme.fg("text", "Opt-in to anonymous usage data sharing?"), 1, 0));
			this.addChild(
				new Text(
					theme.fg(
						"muted",
						"Opting in stores a tracking identifier in settings.json and enables anonymous\nusage analytics. This helps us to better debug, reproduce, and resolve issues\nand bugs within Volt. You can observe what is shared using /privacy and make\nchanges anytime in settings.json.",
					),
					1,
					0,
				),
			);
		}

		this.addChild(new Spacer(1));
		this.addOptionList(
			choices[step].map((option) => option.label),
			this.selected[step],
		);
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				rawKeyHint("↑↓", "navigate") +
					"  " +
					keyHint("tui.select.confirm", this.stepIndex + 1 < this.options.steps.length ? "continue" : "finish") +
					"  " +
					keyHint("tui.select.cancel", "skip setup"),
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
	}

	private addOptionList(labels: string[], selectedIndex: number): void {
		for (let i = 0; i < labels.length; i++) {
			const isSelected = i === selectedIndex;
			const prefix = isSelected ? theme.fg("accent", "→ ") : "  ";
			const label = isSelected ? theme.fg("accent", labels[i]) : theme.fg("text", labels[i]);
			this.addChild(new Text(`${prefix}${label}`, 1, 0));
		}
	}

	private moveSelection(delta: number): void {
		const step = this.options.steps[this.stepIndex];
		const next = Math.max(0, Math.min(choices[step].length - 1, this.selected[step] + delta));
		if (next === this.selected[step]) return;
		this.selected[step] = next;
		if (step === "theme") this.options.onThemePreview(THEME_OPTIONS[next].value);
		this.update();
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
			this.moveSelection(-1);
		} else if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
			this.moveSelection(1);
		} else if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			if (this.stepIndex + 1 < this.options.steps.length) {
				this.stepIndex++;
				this.update();
			} else {
				const result: FirstTimeSetupResult = {};
				const { steps } = this.options;
				if (steps.includes("theme")) result.theme = THEME_OPTIONS[this.selected.theme].value;
				if (steps.includes("tuiMode")) result.tuiMode = TUI_MODE_OPTIONS[this.selected.tuiMode].value;
				if (steps.includes("enableAnalytics"))
					result.enableAnalytics = ANALYTICS_OPTIONS[this.selected.enableAnalytics].value;
				this.options.onSubmit(result);
			}
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.options.onCancel();
		}
	}
}
