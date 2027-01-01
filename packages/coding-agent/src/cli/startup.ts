/** Startup logic shared by the daemon-backed terminal and in-process sessions. */
import { createInterface } from "node:readline";
import type { ImageContent } from "@hansjm10/volt-ai";
import chalk from "chalk";
import { ENV_SESSION_DIR, expandTildePath, isDevelopmentRuntime } from "../config.ts";
import type { AgentSessionDiagnostic } from "../core/agent-session-services.ts";
import type { ExtensionDefinition } from "../core/extensions/types.ts";
import { settingsJsonErrorText } from "../core/host/host-notices.ts";
import type { SettingsManager, SettingsScope } from "../core/settings-manager.ts";
import { normalizePath } from "../utils/paths.ts";
import type { Args } from "./args.ts";
import { buildInitialMessage } from "./initial-message.ts";

export interface StartupContext {
	readonly cwd: string;
	readonly agentDir: string;
	readonly startupSettingsManager: SettingsManager;
	readonly requestedProfile: string | undefined;
	readonly requestedSessionName: string | undefined;
	readonly extensionFactories: ExtensionDefinition[] | undefined;
}

/** What is wrong with single settings. A file that could not be read is left out: see `unreadSettings`. */
export function collectSettingsDiagnostics(
	settingsManager: SettingsManager,
	context: string,
): AgentSessionDiagnostic[] {
	return settingsManager
		.drainErrors()
		.filter(({ kind }) => kind !== "load")
		.map(({ scope, error }) => ({
			type: "warning",
			message: `(${context}, ${scope} settings) ${error.message}`,
		}));
}

/** The settings file of `scope` when it could not be read, for a start that no TUI follows: the TUI's report names it. */
export function unreadSettings(settingsManager: SettingsManager, scope: SettingsScope): AgentSessionDiagnostic[] {
	const error = settingsManager.getLoadError(scope);
	return error === null ? [] : [{ type: "warning", message: settingsJsonErrorText(error) }];
}

export function reportDiagnostics(diagnostics: readonly AgentSessionDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const color = diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(color(`${prefix}${diagnostic.message}`));
	}
}

export function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

/** `--session-dir`, the environment's, or the settings': the store a session lookup or creation uses. */
export function resolveSessionDir(
	parsed: Args,
	settingsManager: Pick<SettingsManager, "getSessionDir">,
): string | undefined {
	if (parsed.sessionDir) return normalizePath(parsed.sessionDir);
	// A shared setting or inherited variable must not silently select installed history.
	if (isDevelopmentRuntime) return undefined;
	const envSessionDir = process.env[ENV_SESSION_DIR];
	return envSessionDir ? expandTildePath(envSessionDir) : settingsManager.getSessionDir();
}

/** Whether the user named the session store, in which case project trust cannot move it. */
export function hasExplicitSessionDir(parsed: Args): boolean {
	return Boolean(parsed.sessionDir) || (!isDevelopmentRuntime && Boolean(process.env[ENV_SESSION_DIR]));
}

export async function prepareInitialMessage(
	parsed: Args,
	autoResizeImages: boolean,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	// Only @file arguments need the image codecs.
	const { processFileArguments } = await import("./file-processor.ts");
	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Prompt user for yes/no confirmation */
export async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.question(`${message} [y/N] `, (answer) => {
			rl.close();
			resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
		});
	});
}
