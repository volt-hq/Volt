import type { HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";
import { styledTextToPlain } from "@hansjm10/volt-tui";
import chalk from "chalk";
import type { ProjectTrustContext } from "../core/extensions/types.ts";
import type { AppMode } from "../core/project-trust.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import type { WorkspaceRegistration } from "../daemon/control-protocol.ts";
import { type StartupTerminal, showStartupInput, showStartupSelector } from "./startup-ui.ts";

export function createProjectTrustContext(options: {
	cwd: string;
	mode: AppMode;
	settingsManager: SettingsManager;
	hasUI: boolean;
}): ProjectTrustContext {
	return {
		cwd: options.cwd,
		mode: options.mode === "interactive" ? "rpc" : options.mode,
		hasUI: options.hasUI,
		ui: {
			select: async (title, selectOptions) => {
				if (!options.hasUI) {
					return undefined;
				}
				if (options.mode !== "interactive") {
					return undefined;
				}
				return showStartupSelector(
					options.settingsManager,
					title,
					selectOptions.map((option) => ({ label: option, value: option })),
				);
			},
			confirm: async (title, message) => {
				if (!options.hasUI) {
					return false;
				}
				if (options.mode !== "interactive") {
					return false;
				}
				return (
					(await showStartupSelector(options.settingsManager, `${title}\n${message}`, [
						{ label: "Yes", value: true },
						{ label: "No", value: false },
					])) ?? false
				);
			},
			input: async (title, placeholder) => {
				if (!options.hasUI) {
					return undefined;
				}
				if (options.mode !== "interactive") {
					return undefined;
				}
				return showStartupInput(options.settingsManager, title, placeholder);
			},
			notify: (message, type = "info") => {
				if (options.mode !== "interactive") {
					const color = type === "error" ? chalk.red : type === "warning" ? chalk.yellow : chalk.cyan;
					console.error(color(styledTextToPlain(message)));
				}
			},
		},
	};
}

/**
 * Answer on the terminal, before the interactive TUI starts, what a daemon
 * worker deciding a project's trust for it asks: its trust prompt, or a
 * `project_trust` hook's dialog. It shows until the user answers, its
 * `timeoutMs` passes, or `signal` aborts (the worker no longer waits for it).
 * A secret input is never asked here.
 */
export async function answerStartupHostRequest(
	terminal: StartupTerminal,
	request: HostPromptRequest,
	signal: AbortSignal,
): Promise<HostResponse | undefined> {
	const promptOptions = { signal, ...(request.timeoutMs === undefined ? {} : { timeout: request.timeoutMs }) };
	switch (request.kind) {
		case "select": {
			const options = request.options.map((option) => ({ label: option, value: option }));
			const value = await terminal.select(request.title, options, promptOptions);
			return value === undefined ? undefined : { value };
		}
		case "confirm": {
			const confirmed = await terminal.select(
				`${request.title}\n${request.message}`,
				[
					{ label: "No", value: false },
					{ label: "Yes", value: true },
				],
				promptOptions,
			);
			return confirmed === undefined ? undefined : { confirmed };
		}
		case "input": {
			if (request.secret === true) return undefined;
			const value = await terminal.input(request.title, request.placeholder, promptOptions);
			return value === undefined ? undefined : { value };
		}
	}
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
	return terminal.select<WorkspaceRegistration>(
		`Register ${directory} as a Volt workspace? Paired devices with access to all workspaces could read files there`,
		[
			{ label: "No, register it for this computer only", value: "local" },
			{ label: "Yes, register it for paired devices too", value: "shared" },
		],
	);
}
