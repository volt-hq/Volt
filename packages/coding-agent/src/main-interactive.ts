import chalk from "chalk";
import type { Args } from "./cli/args.ts";
import { askStartupWorkspaceRegistration } from "./cli/project-trust.ts";
import {
	collectSettingsDiagnostics,
	hasExplicitSessionDir,
	isTruthyEnvFlag,
	prepareInitialMessage,
	promptConfirm,
	reportDiagnostics,
	resolveSessionDir,
	type StartupContext,
	unreadSettings,
} from "./cli/startup.ts";
import { pendingSetupSteps, StartupTerminal, showFirstTimeSetup, supportsFirstTimeSetup } from "./cli/startup-ui.ts";
import { resolveTuiStartupTarget, startupLooksUpStore, type TuiStartupExit } from "./cli/tui-startup.ts";
import { createWorkerSpawnOptions } from "./cli/worker-options.ts";
import { answerHostPrompt } from "./client/host-prompt.ts";
import type { AgentSessionDiagnostic } from "./core/agent-session-services.ts";
import { resolveConversationProject } from "./core/project-trust.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { stopThemeWatcher } from "./core/theme/runtime.ts";
import { printTimings, time } from "./core/timings.ts";
import { hasTrustRequiringProjectResources } from "./core/trust-manager.ts";
import { DaemonConnector } from "./modes/interactive/daemon-connector.ts";
import { InteractiveMode } from "./modes/interactive/interactive-mode.ts";
import { programResumeToken } from "./modes/interactive/program-resume.ts";
import { terminalView } from "./modes/interactive/terminal-view.ts";
import { resolvePath } from "./utils/paths.ts";

/**
 * Run the interactive TUI as a client of a daemon worker (Phase 7 plan §9
 * row 8): resolve the conversation it opens read-only, then attach through
 * the daemon connector, which starts the daemon when none runs. The worker
 * decides the conversation's project trust, asking the TUI its trust prompt
 * (P7-8b), and creates a new conversation's log only then, in the store a
 * trusted project names (#1127). A lookup of a stored conversation in a
 * project that may name its own store waits for a worker to decide that
 * trust first, asking on the terminal. The TUI renders and takes typing
 * before its worker is ready.
 */
export async function runInteractive(
	parsed: Args,
	context: StartupContext,
	resumeToken: string | undefined,
): Promise<void> {
	const { cwd, agentDir, startupSettingsManager, requestedProfile } = context;
	const view = terminalView();
	const report = (diagnostics: readonly AgentSessionDiagnostic[]): void => {
		if (view) {
			for (const { type, message } of diagnostics) {
				view.terminal.write(`${type}: ${message}\n`.replaceAll("\n", "\r\n"));
			}
		} else reportDiagnostics(diagnostics);
	};
	// If startup ends before the TUI can report, name each unread file unless the failure already does
	// (as when the global file keeps the daemon from starting). Only displaySettings has read a trusted project.
	const reportUnreadSettings = (message: string, settings = startupSettingsManager): void => {
		const unread = [...unreadSettings(settings, "global"), ...unreadSettings(settings, "project")];
		report(unread.filter((diagnostic) => !message.includes(diagnostic.message)));
	};
	const failStartup = (error: unknown, settings = startupSettingsManager): void => {
		const message = error instanceof Error ? error.message : String(error);
		reportUnreadSettings(message, settings);
		if (view) throw error;
		reportDiagnostics([{ type: "error", message }]);
		process.exitCode = 1;
	};
	const benchmark = !view && isTruthyEnvFlag(process.env.VOLT_STARTUP_BENCHMARK);
	const setupSteps =
		!benchmark && supportsFirstTimeSetup() ? pendingSetupSteps(startupSettingsManager, parsed.tuiMode) : [];
	if (setupSteps.length > 0) {
		await showFirstTimeSetup(startupSettingsManager, setupSteps);
		time("firstTimeSetup");
	}
	view?.disconnected.throwIfAborted();
	const token = programResumeToken(resumeToken, view?.env ?? process.env, agentDir);
	const store = resolveSessionDir(parsed, startupSettingsManager);
	// The daemon and its workers run elsewhere: a relative store is this directory's, as in-process.
	const sessionDir = store === undefined ? undefined : resolvePath(store, cwd);
	if (context.extensionFactories !== undefined && context.extensionFactories.length > 0) {
		return failStartup(
			new Error(
				"extension factories run in this process; an interactive TUI runs its conversations in daemon workers. Build InteractiveMode over an InProcessConnector instead.",
			),
		);
	}
	const connector = new DaemonConnector({
		agentDir,
		spawn: createWorkerSpawnOptions(parsed, {
			cwd,
			env: view?.env ?? process.env,
			...(requestedProfile === undefined ? {} : { profile: requestedProfile }),
		}),
		...(sessionDir === undefined ? {} : { sessionDir }),
	});
	// The store the user named holds every session; otherwise a new one's worker chooses it once it decided the trust.
	const newSessionDir = hasExplicitSessionDir(parsed) ? sessionDir : undefined;
	let lookupSessionDir = sessionDir;
	if (
		startupLooksUpStore(parsed) &&
		newSessionDir === undefined &&
		hasTrustRequiringProjectResources(resolveConversationProject(agentDir, cwd).projectCwd)
	) {
		// The project may name its own store, which counts only once trusted: a worker decides that first.
		// Its questions end with it, and the terminal is free again before anything else uses it.
		const terminal = new StartupTerminal(startupSettingsManager);
		try {
			lookupSessionDir = await connector
				.preflightProjectTrust(cwd, {
					askHostRequest: (request, signal) => answerHostPrompt(terminal, request, signal),
					askWorkspaceRegistration: (directory) => askStartupWorkspaceRegistration(terminal, directory),
				})
				.finally(() => terminal.dispose());
		} catch (error) {
			await connector.dispose();
			return failStartup(error);
		}
	}
	try {
		const startup = await resolveTuiStartupTarget(parsed, {
			cwd,
			sessionDir: lookupSessionDir,
			newSessionDir,
			agentDir,
			settingsManager: startupSettingsManager,
			confirm: view
				? async (message) => {
						const terminal = new StartupTerminal(startupSettingsManager);
						try {
							const response = await terminal.select(message, ["No", "Yes"], { signal: view.disconnected });
							return response.kind === "answered" && response.value === "Yes";
						} finally {
							await terminal.dispose();
						}
					}
				: promptConfirm,
		}).catch(
			(error: unknown): TuiStartupExit => ({
				exit: 1,
				message: error instanceof Error ? error.message : String(error),
			}),
		);
		if ("exit" in startup) {
			await connector.dispose();
			if (startup.message) reportUnreadSettings(startup.message);
			if (view) {
				if (startup.message) view.terminal.write(`Error: ${startup.message}\r\n`);
				return view.finish(startup.exit);
			}
			if (startup.message !== undefined) console.error(chalk.red(`Error: ${startup.message}`));
			process.exitCode = startup.exit;
			return;
		}
		view?.disconnected.throwIfAborted();
		connector.start(startup);
		time("resolveStartupTarget");
		// The project its conversation loads, as its worker resolves it: the workspace's for a pull request review checkout.
		const project = resolveConversationProject(agentDir, startup.cwd);
		// Until the worker decides, the TUI reads a project's settings only when nothing in it needs trust, or
		// `--approve` trusts it: the worker's `project_trust` hooks may decide otherwise than the saved decision.
		const projectTrusted =
			!hasTrustRequiringProjectResources(project.projectCwd) ||
			(parsed.projectTrustOverride === true && project.trustPath !== undefined);
		const displaySettings = SettingsManager.create(project.projectCwd, agentDir, {
			projectTrusted,
			profile: requestedProfile,
		});
		report([
			// On the terminal, main.ts reported them before.
			...(view ? collectSettingsDiagnostics(startupSettingsManager, "startup session lookup") : []),
			...collectSettingsDiagnostics(displaySettings, "interactive startup"),
		]);
		const initial = await prepareInitialMessage(parsed, displaySettings.getImageAutoResize()).catch(
			(error: unknown) => failStartup(error, displaySettings),
		);
		if (!initial) return connector.dispose();
		const interactiveMode = new InteractiveMode(connector, {
			// The TUI reads its own settings in the project its conversation starts in, then with the trust its worker decided.
			settingsScope: {
				cwd: project.projectCwd,
				projectTrusted,
				...(requestedProfile === undefined ? {} : { profile: requestedProfile }),
			},
			autoTrustOnReloadCwd:
				parsed.projectTrustOverride === undefined && !hasTrustRequiringProjectResources(project.projectCwd)
					? startup.cwd
					: undefined,
			...initial,
			initialMessages: parsed.messages,
			...(context.requestedSessionName === undefined ? {} : { sessionName: context.requestedSessionName }),
			...(token === undefined ? {} : { programResumeToken: token }),
			verbose: parsed.verbose,
			...(parsed.tuiMode !== undefined ? { tuiMode: parsed.tuiMode } : {}),
		});
		if (benchmark) {
			// Startup ends once the TUI shows its conversation: attached to its worker, caught up with its log.
			await interactiveMode.init();
			time("interactiveMode.init");
			printTimings();
			interactiveMode.stop();
			await connector.dispose();
			stopThemeWatcher();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			return;
		}
		printTimings();
		await interactiveMode.run();
	} catch (error) {
		await connector.dispose();
		throw error;
	}
}
