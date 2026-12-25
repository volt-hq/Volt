/** Startup logic shared by the daemon-backed terminal and in-process sessions. */
import { createInterface } from "node:readline";
import type { ImageContent } from "@hansjm10/volt-ai";
import chalk from "chalk";
import { ENV_SESSION_DIR, expandTildePath } from "../config.ts";
import type { AgentSessionDiagnostic } from "../core/agent-session-services.ts";
import type { ExtensionDefinition } from "../core/extensions/types.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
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

export function collectSettingsDiagnostics(
	settingsManager: SettingsManager,
	context: string,
): AgentSessionDiagnostic[] {
	return settingsManager.drainErrors().map(({ scope, error }) => ({
		type: "warning",
		message: `(${context}, ${scope} settings) ${error.message}`,
	}));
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
	const envSessionDir = process.env[ENV_SESSION_DIR];
	return (
		(parsed.sessionDir ? normalizePath(parsed.sessionDir) : undefined) ??
		(envSessionDir ? expandTildePath(envSessionDir) : undefined) ??
		settingsManager.getSessionDir()
	);
}

/** Whether the user named the session store, in which case project trust cannot move it. */
export function hasExplicitSessionDir(parsed: Args): boolean {
	return Boolean(parsed.sessionDir) || Boolean(process.env[ENV_SESSION_DIR]);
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
