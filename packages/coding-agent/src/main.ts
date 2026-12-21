/** Select a CLI entry before loading its implementation. */
import chalk from "chalk";
import { type Args, parseArgs } from "./cli/args.ts";
import { collectSettingsDiagnostics, isTruthyEnvFlag, reportDiagnostics, type StartupContext } from "./cli/startup.ts";
import { getAgentDir, getPackageDir, VERSION } from "./config.ts";
import type { ExtensionDefinition } from "./core/extensions/types.ts";
import { applyHttpProxySettings, configureHttpDispatcher, deferHttpDispatcher } from "./core/http-dispatcher.ts";
import { takeOverStdout } from "./core/output-guard.ts";
import type { AppMode } from "./core/project-trust.ts";
import { assertValidSessionId } from "./core/session-manager.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { resetTimings, time } from "./core/timings.ts";
import { cleanupSelfUpdateQuarantine } from "./utils/self-update-native-quarantine.ts";
import { removeUncarriedEnvironment } from "./utils/uncarried-environment.ts";

function resolveRequestedProfile(parsed: Args): string | undefined {
	const profile = parsed.profile ?? process.env.VOLT_PROFILE;
	const trimmed = profile?.trim();
	return trimmed ? trimmed : undefined;
}

function stripCommandProfileArgs(args: readonly string[]): { args: string[]; profile?: string; error?: string } {
	const commandArgs: string[] = [];
	let profile: string | undefined;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--profile") {
			const value = args[index + 1];
			if (value === undefined || value.startsWith("-")) {
				return { args: [...args], error: "--profile requires a value" };
			}
			profile = value;
			index++;
			continue;
		}
		commandArgs.push(arg);
	}

	return { args: commandArgs, profile };
}

function resolveAppMode(parsed: Args, stdinIsTTY: boolean, stdoutIsTTY: boolean): AppMode {
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY || !stdoutIsTTY) {
		return "print";
	}
	return "interactive";
}

function isPlainRuntimeMetadataCommand(parsed: Args): boolean {
	return !parsed.print && parsed.mode === undefined && (parsed.help === true || parsed.listModels !== undefined);
}

function validateForkFlags(parsed: Args): void {
	if (!parsed.fork) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --fork cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

function validateSessionIdFlags(parsed: Args): void {
	if (parsed.sessionId === undefined) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --session-id cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}

	try {
		assertValidSessionId(parsed.sessionId);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

export interface MainOptions {
	extensionFactories?: ExtensionDefinition[];
}

export async function main(args: string[], options?: MainOptions) {
	// What Volt never carries, a terminal's Program Resume (OSC 7577) token among it, leaves this process's
	// environment before anything inherits it: a daemon, a worker, a tool, an editor. Only the interactive TUI
	// keeps the token, to report its own resume command.
	const resumeToken = process.env.OSC7577_TOKEN;
	removeUncarriedEnvironment(process.env);
	resetTimings();
	const offlineMode = args.includes("--offline") || isTruthyEnvFlag(process.env.VOLT_OFFLINE);
	if (offlineMode) {
		process.env.VOLT_OFFLINE = "1";
		process.env.VOLT_SKIP_VERSION_CHECK = "1";
	}

	cleanupSelfUpdateQuarantine(getPackageDir());

	const commandProfileArgs = stripCommandProfileArgs(args);
	if (commandProfileArgs.error) {
		console.error(chalk.red(`Error: ${commandProfileArgs.error}`));
		process.exitCode = 1;
		return;
	}
	const command = commandProfileArgs.args[0];
	if (command === "daemon" && commandProfileArgs.args[1] === "worker") {
		// A conversation worker connects to the daemon without loading its services or inventory process.
		const { runWorkerCommand } = await import("./daemon/worker/process.ts");
		return runWorkerCommand(getAgentDir());
	}
	// Daemon and remote commands run before loading settings. Neither service belongs in a terminal.
	if (command === "daemon") {
		const { handleDaemonCommand } = await import("./daemon/cli.ts");
		await handleDaemonCommand(commandProfileArgs.args);
		return;
	}
	if (command === "remote") {
		// Keep remote administration out of local terminal startup.
		const { handleRemoteControlCommand } = await import("./daemon/remote-cli.ts");
		await handleRemoteControlCommand(commandProfileArgs.args);
		return;
	}

	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const bootstrapSettingsManager = SettingsManager.create(cwd, agentDir, {
		projectTrusted: false,
		profile: commandProfileArgs.profile,
	});
	applyHttpProxySettings(bootstrapSettingsManager.getGlobalSettings().httpProxy);
	if (args.length === 0 && process.stdin.isTTY && process.stdout.isTTY) deferHttpDispatcher();
	else configureHttpDispatcher();

	const commandRuntimeOptions = {
		extensionFactories: options?.extensionFactories,
		profile:
			commandProfileArgs.profile !== undefined
				? commandProfileArgs.profile.trim() || undefined
				: process.env.VOLT_PROFILE?.trim() || undefined,
	};
	// Only explicit management commands need the store, package manager UI or MCP command handlers.
	if (command === "store") {
		const { handleStoreCommand } = await import("./store/store-cli.ts");
		await handleStoreCommand(commandProfileArgs.args, commandRuntimeOptions);
		return;
	}
	if (command === "mcp") {
		// Normal terminals use MCP through the worker.
		const { handleMcpCommand } = await import("./mcp-cli.ts");
		await handleMcpCommand(commandProfileArgs.args, commandRuntimeOptions);
		return;
	}
	if (
		command === "config" ||
		command === "install" ||
		command === "remove" ||
		command === "uninstall" ||
		command === "update" ||
		command === "list"
	) {
		// Package management has its own settings and UI.
		const { handleConfigCommand, handlePackageCommand } = await import("./package-manager-cli.ts");
		if (command === "config") {
			await handleConfigCommand(commandProfileArgs.args, commandRuntimeOptions);
			return;
		}
		await handlePackageCommand(commandProfileArgs.args, commandRuntimeOptions);
		const exitCode = process.exitCode ?? 0;
		if (process.platform === "win32" && exitCode === 0 && command === "update") {
			// We normally prefer process.exit(0) for package commands so bad extensions cannot keep
			// one-shot commands alive. On Windows, Node can assert after fetch() if process.exit(0)
			// runs during teardown; let successful `volt update` drain naturally instead.
			// https://github.com/nodejs/node/issues/56645
			return;
		}
		process.exit(exitCode);
		return;
	}

	const parsed = parseArgs(args);
	const requestedProfile = resolveRequestedProfile(parsed);
	if (parsed.diagnostics.length > 0) {
		for (const d of parsed.diagnostics) {
			const color = d.type === "error" ? chalk.red : chalk.yellow;
			console.error(color(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}`));
		}
		if (parsed.diagnostics.some((d) => d.type === "error")) {
			process.exit(1);
		}
	}
	time("parseArgs");

	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}

	if (parsed.export) {
		let result: string;
		try {
			// The HTML renderer is only used by --export.
			const { exportFromFile } = await import("./core/export-html/index.ts");
			const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
			result = await exportFromFile(parsed.export, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			console.error(chalk.red(`Error: ${message}`));
			process.exit(1);
		}
		console.log(`Exported to: ${result}`);
		process.exit(0);
	}

	const appMode = resolveAppMode(parsed, process.stdin.isTTY, process.stdout.isTTY);
	const shouldTakeOverStdout = appMode !== "interactive" && !isPlainRuntimeMetadataCommand(parsed);
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC mode"));
		process.exit(1);
	}

	validateForkFlags(parsed);
	validateSessionIdFlags(parsed);
	const requestedSessionName = parsed.name?.trim();
	if (parsed.name !== undefined && !requestedSessionName) {
		console.error(chalk.red("Error: --name requires a non-empty value"));
		process.exit(1);
	}

	// Startup settings are user-only until project trust is decided: an untrusted
	// project's settings must not choose the session store.
	const startupSettingsManager = SettingsManager.create(cwd, agentDir, {
		projectTrusted: false,
		profile: requestedProfile,
	});
	reportDiagnostics(collectSettingsDiagnostics(startupSettingsManager, "startup session lookup"));

	const context: StartupContext = {
		cwd,
		agentDir,
		startupSettingsManager,
		requestedProfile,
		requestedSessionName,
		extensionFactories: options?.extensionFactories,
	};

	// Only interactive sessions attach to a daemon. Help and model listing still need the local extension host.
	if (appMode === "interactive" && !parsed.help && parsed.listModels === undefined) {
		const { runInteractive } = await import("./main-interactive.ts");
		return runInteractive(parsed, context, resumeToken);
	}
	// Keep the conversation host, tools and providers out of the terminal.
	const { runInProcess } = await import("./main-runtime.ts");
	return runInProcess(parsed, appMode, context);
}
