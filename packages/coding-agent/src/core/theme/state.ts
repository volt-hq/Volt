import * as fs from "node:fs";
import * as path from "node:path";
import { getCapabilities } from "@hansjm10/volt-tui";
import { getCustomThemesDir } from "../../config.ts";
import { closeWatcher, watchWithErrorHandler } from "../../utils/fs-watch.ts";
import {
	activateTheme,
	applyTheme,
	getCurrentThemeName,
	initThemeSelection,
	notifyThemeChange,
	registeredThemes,
} from "./active.ts";
import {
	getAvailableThemesWithPaths as coreGetAvailableThemesWithPaths,
	getThemeExportColors as coreGetThemeExportColors,
	getDefaultTheme,
	loadTheme,
	loadThemeFromPath as loadThemeFile,
} from "./discovery.ts";
import type { Theme } from "./theme.ts";
import type { ColorMode, ThemeInfo } from "./types.ts";

export { getCurrentThemeName, getResolvedThemeColors, onThemeChange, theme } from "./active.ts";
export {
	detectTerminalBackgroundFromEnv,
	detectTerminalBackgroundTheme,
	getDefaultTheme,
	getThemeForRgbColor,
	type TerminalBackgroundThemeDetectionOptions,
	type TerminalBackgroundThemeDetector,
	type TerminalThemeDetectionOptions,
} from "./discovery.ts";
export { Theme } from "./theme.ts";
export type {
	TerminalTheme,
	TerminalThemeDetection,
	ThemeBg,
	ThemeColor,
	ThemeInfo,
} from "./types.ts";

function getDefaultColorMode(): ColorMode {
	return getCapabilities().trueColor ? "truecolor" : "256color";
}

export function loadThemeFromPath(themePath: string, mode = getDefaultColorMode()): Theme {
	return loadThemeFile(themePath, mode);
}

export function getAvailableThemes(): string[] {
	return getAvailableThemesWithPaths().map(({ name }) => name);
}

export function getAvailableThemesWithPaths(): ThemeInfo[] {
	return coreGetAvailableThemesWithPaths(registeredThemes);
}

export function getThemeByName(name: string): Theme | undefined {
	try {
		return loadTheme(name, getDefaultColorMode(), registeredThemes);
	} catch {
		return undefined;
	}
}

let themeWatcher: fs.FSWatcher | undefined;
let themeReloadTimer: NodeJS.Timeout | undefined;

export function setRegisteredThemes(themes: Theme[]): void {
	registeredThemes.clear();
	for (const theme of themes) {
		if (theme.name) {
			registeredThemes.set(theme.name, theme);
		}
	}
}

export function initTheme(themeName?: string, enableWatcher: boolean = false): void {
	initThemeSelection(themeName, getDefaultColorMode());
	if (enableWatcher) startThemeWatcher();
}

export function setTheme(name: string, enableWatcher: boolean = false): { success: boolean; error?: string } {
	const mode = getDefaultColorMode();
	try {
		applyTheme(name, mode);
		if (enableWatcher) startThemeWatcher();
		notifyThemeChange();
		return { success: true };
	} catch (error) {
		applyTheme("dark", mode);
		return {
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function setThemeInstance(themeInstance: Theme): void {
	activateTheme("<in-memory>", themeInstance);
	stopThemeWatcher(); // Can't watch a direct instance
	notifyThemeChange();
}

function startThemeWatcher(): void {
	stopThemeWatcher();
	const currentThemeName = getCurrentThemeName();

	// Only watch if it's a custom theme (not built-in)
	if (!currentThemeName || currentThemeName === "dark" || currentThemeName === "light") {
		return;
	}

	const customThemesDir = getCustomThemesDir();
	const watchedThemeName = currentThemeName;
	const watchedFileName = `${watchedThemeName}.json`;
	const themeFile = path.join(customThemesDir, watchedFileName);

	// Only watch if the file exists
	if (!fs.existsSync(themeFile)) {
		return;
	}

	const scheduleReload = () => {
		if (themeReloadTimer) {
			clearTimeout(themeReloadTimer);
		}
		themeReloadTimer = setTimeout(() => {
			themeReloadTimer = undefined;

			// Ignore stale timers after switching themes or stopping the watcher
			if (getCurrentThemeName() !== watchedThemeName) {
				return;
			}

			// Keep the last successfully loaded theme active if the file is temporarily missing
			if (!fs.existsSync(themeFile)) {
				return;
			}

			try {
				// Reload the theme from disk and refresh the registry cache
				const reloadedTheme = loadThemeFromPath(themeFile);
				registeredThemes.set(watchedThemeName, reloadedTheme);
				activateTheme(watchedThemeName, reloadedTheme);
				notifyThemeChange();
			} catch (_error) {
				// Ignore errors (file might be in invalid state while being edited)
			}
		}, 100);
	};

	themeWatcher =
		watchWithErrorHandler(
			customThemesDir,
			(_eventType, filename) => {
				if (getCurrentThemeName() !== watchedThemeName) {
					return;
				}
				if (!filename) {
					scheduleReload();
					return;
				}
				if (filename !== watchedFileName) {
					return;
				}
				scheduleReload();
			},
			() => {
				closeWatcher(themeWatcher);
				themeWatcher = undefined;
			},
		) ?? undefined;
}

export function stopThemeWatcher(): void {
	if (themeReloadTimer) {
		clearTimeout(themeReloadTimer);
		themeReloadTimer = undefined;
	}
	closeWatcher(themeWatcher);
	themeWatcher = undefined;
}

/**
 * Get explicit export colors from theme JSON, if specified.
 * Returns undefined for each color that isn't explicitly set.
 */
export function getThemeExportColors(themeName?: string): {
	pageBg?: string;
	cardBg?: string;
	infoBg?: string;
} {
	const name = themeName ?? getCurrentThemeName() ?? getDefaultTheme();
	return coreGetThemeExportColors(name, registeredThemes);
}

export { getLanguageFromPath } from "../../utils/language.ts";
