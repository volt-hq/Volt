import { AsyncLocalStorage } from "node:async_hooks";
import type { FSWatcher } from "node:fs";
/** Shared theme state. The daemon resolves tokens without probing the terminal. */
import { getDefaultTheme, loadTheme, getResolvedThemeColors as resolveColors } from "./discovery.ts";
import type { Theme } from "./theme.ts";
import type { ColorMode } from "./types.ts";

// Use globalThis to share theme across module loaders (tsx + jiti in dev mode)
const THEME_KEY = Symbol.for("@hansjm10/volt-coding-agent:theme");
interface ThemeState {
	current?: Theme;
	name?: string;
	changed?: () => void;
	registered: Map<string, Theme>;
	watcher?: FSWatcher;
	reloadTimer?: NodeJS.Timeout;
}
const themes = new AsyncLocalStorage<ThemeState>();
const processState: ThemeState = { registered: new Map() };

export function withViewTheme<T>(run: () => T): T {
	return themes.run({ registered: new Map() }, run);
}

export function themeState(): ThemeState {
	return themes.getStore() ?? processState;
}

export const theme: Theme = new Proxy({} as Theme, {
	get(_target, prop) {
		const view = themes.getStore();
		const t = view ? view.current : (globalThis as Record<symbol, Theme>)[THEME_KEY];
		if (!t) throw new Error("Theme not initialized. Call initTheme() first.");
		return (t as unknown as Record<string | symbol, unknown>)[prop];
	},
});

/** Name of the theme most recently applied via initTheme/setTheme ("<in-memory>" for direct instances). */
export function getCurrentThemeName(): string | undefined {
	return themeState().name;
}

export function getResolvedThemeColors(themeName?: string): Record<string, string> {
	return resolveColors(themeName ?? themeState().name ?? getDefaultTheme(), themeState().registered);
}

export function onThemeChange(callback: () => void): void {
	themeState().changed = callback;
}

export function notifyThemeChange(): void {
	themeState().changed?.();
}

export function activateTheme(name: string, instance: Theme): void {
	const view = themes.getStore();
	if (view) view.current = instance;
	else (globalThis as Record<symbol, Theme>)[THEME_KEY] = instance;
	themeState().name = name;
}

/** Validate before publishing. A rejected control request must leave the current theme intact. */
export function applyTheme(name: string, mode: ColorMode): void {
	activateTheme(name, loadTheme(name, mode, themeState().registered));
}

export function initThemeSelection(themeName: string | undefined, mode: ColorMode): void {
	try {
		applyTheme(themeName ?? getDefaultTheme(), mode);
	} catch {
		applyTheme("dark", mode);
	}
}
