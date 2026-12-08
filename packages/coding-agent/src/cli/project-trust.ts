import { styledTextToPlain } from "@hansjm10/volt-tui";
import chalk from "chalk";
import type { ProjectTrustContext } from "../core/extensions/types.ts";
import { hostRequestTrustContext } from "../core/host/trust-prompts.ts";
import type { AppMode } from "../core/project-trust.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import type { WorkspaceRegistration } from "../daemon/control-protocol.ts";
import { type StartupTerminal, showStartupHostPrompt, startupSelection } from "./startup-ui.ts";

/**
 * The trust prompts of an in-process CLI command: in interactive mode with a
 * UI, each is a host prompt shown on the terminal and answered as every
 * terminal client answers it; otherwise nothing is asked, and notices print
 * to stderr.
 */
export function createProjectTrustContext(options: {
	cwd: string;
	mode: AppMode;
	settingsManager: SettingsManager;
	hasUI: boolean;
}): ProjectTrustContext {
	const asks = options.hasUI && options.mode === "interactive";
	return hostRequestTrustContext({
		cwd: options.cwd,
		mode: options.mode === "interactive" ? "rpc" : options.mode,
		hasUI: () => options.hasUI,
		ask: async (request, signal) =>
			asks ? showStartupHostPrompt(options.settingsManager, request, signal) : undefined,
		notify: (message, type) => {
			if (options.mode !== "interactive") {
				const color = type === "error" ? chalk.red : type === "warning" ? chalk.yellow : chalk.cyan;
				console.error(color(styledTextToPlain(message)));
			}
		},
	});
}

/**
 * Ask on the terminal, before the interactive TUI starts, how to register a
 * sensitive directory no workspace holds (D17), as the TUI asks: the safe
 * answer first; dismissing it registers nothing.
 */
export async function askStartupWorkspaceRegistration(
	terminal: StartupTerminal,
	directory: string,
): Promise<WorkspaceRegistration | undefined> {
	const options: Array<{ label: string; value: WorkspaceRegistration }> = [
		{ label: "No, register it for this computer only", value: "local" },
		{ label: "Yes, register it for paired devices too", value: "shared" },
	];
	return startupSelection(
		options,
		await terminal.select(
			`Register ${directory} as a Volt workspace? Paired devices with access to all workspaces could read files there`,
			options.map((option) => option.label),
		),
	);
}
