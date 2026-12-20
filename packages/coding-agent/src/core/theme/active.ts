/** Shared theme state. The daemon resolves tokens without probing the terminal. */
import { getDefaultTheme, loadTheme, getResolvedThemeColors as resolveColors } from "./discovery.ts";
import type { Theme } from "./theme.ts";
import type { ColorMode } from "./types.ts";

// Use globalThis to share theme across module loaders (tsx + jiti in dev mode)
const THEME_KEY = Symbol.for("@hansjm10/volt-coding-agent:theme");
const THEME_KEY_OLD = Symbol.for("@hansjm10/volt-coding-agent:theme");

// Export theme as a getter that reads from globalThis
// This ensures all module instances (tsx, jiti) see the same theme
export const theme: Theme = new Proxy({} as Theme, {
	get(_target, prop) {
		const t = (globalThis as Record<symbol, Theme>)[THEME_KEY];
		if (!t) throw new Error("Theme not initialized. Call initTheme() first.");
		return (t as unknown as Record<string | symbol, unknown>)[prop];
	},
});

let currentThemeName: string | undefined;
let onThemeChangeCallback: (() => void) | undefined;
export const registeredThemes = new Map<string, Theme>();

/** Name of the theme most recently applied via initTheme/setTheme ("<in-memory>" for direct instances). */
export function getCurrentThemeName(): string | undefined {
	return currentThemeName;
}

export function getResolvedThemeColors(themeName?: string): Record<string, string> {
	return resolveColors(themeName ?? currentThemeName ?? getDefaultTheme(), registeredThemes);
}

export function onThemeChange(callback: () => void): void {
	onThemeChangeCallback = callback;
}

export function notifyThemeChange(): void {
	onThemeChangeCallback?.();
}

export function activateTheme(name: string, instance: Theme): void {
	(globalThis as Record<symbol, Theme>)[THEME_KEY] = instance;
	(globalThis as Record<symbol, Theme>)[THEME_KEY_OLD] = instance;
	currentThemeName = name;
}

/** Validate before publishing. A rejected control request must leave the current theme intact. */
export function applyTheme(name: string, mode: ColorMode): void {
	activateTheme(name, loadTheme(name, mode, registeredThemes));
}

export function initThemeSelection(themeName: string | undefined, mode: ColorMode): void {
	try {
		applyTheme(themeName ?? getDefaultTheme(), mode);
	} catch {
		applyTheme("dark", mode);
	}
}
