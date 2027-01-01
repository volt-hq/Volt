/**
 * The volt CLI's connector (Phase 7 plan §1, "The TUI as a client"): the
 * TUI's conversations run in the daemon's conversation workers, and the TUI
 * is a client of each over a stream the daemon relays (daemon-hosted
 * conversations RFC §4.3, §6, §7).
 *
 * The connector keeps one control connection to the daemon as a TUI. It
 * starts the daemon when none runs (`ensureDaemonRunning`; the daemon is
 * mandatory for the TUI), checks that it runs this Volt version (D7: an idle
 * daemon of another version that a terminal started is restarted in place
 * once, else the TUI refuses with what to run), and opens each conversation with
 * `conversation_open`: the TUI's environment, working directory, and CLI
 * options as its spawn options, and the TUI process's client key, which the
 * worker answers retried intents by. The answer's single-use relay ticket
 * dials the TUI's end of the stream, a JSONL transport for the TUI's
 * protocol client.
 *
 * A conversation in a sensitive directory no workspace holds is registered
 * only once the user answered how (D17): shared with paired devices, or
 * local to this host. The worker opening a conversation decides its project
 * trust (P7-8b): what it asks meanwhile (its trust prompt, a `project_trust`
 * hook's dialog) reaches the TUI as `conversation_host_request` on this
 * control connection, which the open's client answers; `--approve` and
 * `--no-approve` go only to the startup conversation's project. Before the
 * TUI looks up a stored conversation in a project that may name its own
 * store, a worker decides that project's trust the same way
 * (`preflightProjectTrust`, #1127): the store it leads to is where the TUI
 * looks, and the decision goes with the TUI's later opens. A new
 * conversation's worker reports where it created its log. A move
 * leads the client to a conversation by id: the connector finds where it is
 * stored (read-only; a conversation only a worker holds, such as the one a
 * `--no-session` TUI starts on, has no store) and opens it there, saying why
 * when a session change of the client's own led there (its `session_start`
 * reason, and the conversation it left). When the conversation's own working
 * directory is gone, it runs in the one the user confirmed before the move,
 * in the TUI's once the daemon asked the user, or where it is open already:
 * the connector never chooses one (#1838). When it stays where it is open
 * because it is in use, the client hears so (#1849). A stored conversation
 * whose managed worktree checkout was archived is restored first, pinned for
 * as long as the control connection lasts.
 *
 * Connections can end unannounced (a worker exited, the daemon restarted):
 * the client resumes on a connection the connector opens again
 * (`reconnects`), unless the conversation's workspace was unregistered
 * meanwhile. When the conversation's folder is gone by then, the connector
 * opens it as a `/resume` does, so the daemon asks the user whether to go on
 * in the folder Volt was started in (#1871). When the daemon announced its
 * shutdown (`daemon_shutdown`, D16), the connector waits 10 s for a restart
 * before it starts the daemon itself. Quitting the TUI detaches it; its
 * conversations keep running in their workers (`runsInBackground`, D6).
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { HostResponse } from "@hansjm10/volt-protocol";
import {
	type ConnectorDaemon,
	type ConnectorOpenOptions,
	type ConnectorTarget,
	type ConversationConnector,
	ConversationUnavailableError,
	type OpenedConversation,
	type SessionChangeCause,
} from "../../client/conversation-connector.ts";
import {
	DaemonConversationOpenError,
	openDaemonConversation,
	openNotices,
	WorkspaceConfirmationRequiredError,
} from "../../client/daemon-conversation.ts";
import { getCliCommand, getProjectCliCommand, VERSION } from "../../config.ts";
import { settingsJsonErrorText } from "../../core/host/host-notices.ts";
import { sameFilesystemLocation } from "../../core/host/session-summaries.ts";
import { projectTrustPath } from "../../core/project-trust.ts";
import type { RpcTransport } from "../../core/protocol/transport/transport.ts";
import { findSessionByExactId } from "../../core/session-lookup.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { time } from "../../core/timings.ts";
import { createDaemonClient, type DaemonClient } from "../../daemon/control-client.ts";
import {
	type ControlEvent,
	type ConversationOpenCause,
	type ConversationOpenTarget,
	PROTOCOL_VERSION,
	type ProjectTrustDecision,
	type WorkerSpawnOptions,
	type WorkspaceRegistration,
} from "../../daemon/control-protocol.ts";
import { getDaemonPaths } from "../../daemon/paths.ts";
import { isDaemonServiceProcess } from "../../daemon/service-install.ts";
import { localWorktreePlacements, unavailableWorktreeMessage } from "../../daemon/session-worktree.ts";
import {
	type DaemonProbeResult,
	describeDaemonAccessDenied,
	ensureDaemonRunning,
	probeDaemon,
	waitForDaemonExit,
} from "../../daemon/spawn.ts";
import { sessionOptionsAfterStartup } from "../../daemon/worker-spawn-options.ts";
import { isPathUnderWorktreesRoot } from "../../daemon/worktree-manager.ts";

/** How long after the daemon announced its shutdown the TUI waits for a restart before starting the daemon itself (D16). */
export const DAEMON_RESTART_GRACE_MS = 10_000;
/** How long a daemon whose readiness the start could not confirm (it waits for a previous daemon's workers) is waited for. */
const DAEMON_START_EXTRA_WAIT_MS = 90_000;
const DAEMON_START_POLL_MS = 500;
/** How long a connection its host ended shutting down waits for the daemon to announce its shutdown. */
const SHUTDOWN_ANNOUNCEMENT_WAIT_MS = 1_000;
/**
 * How long a daemon that serves the TUI is waited for to finish starting: offline, its phone
 * transport waits for its relay for as long as that lasts.
 */
const DAEMON_STARTED_WAIT_MS = 10_000;
const DAEMON_STARTED_POLL_MS = 200;

/** Refusals of an open that another try does not change. */
const FINAL_OPEN_REFUSALS = new Set([
	"forbidden",
	"invalid_request",
	"invalid_cwd",
	"session_not_found",
	"session_exists",
	"session_unavailable",
	"conversation_in_use",
	"open_failed",
]);

/** How the connector reaches the daemon; the daemon's own spawn module by default. */
export interface DaemonConnectorDaemon extends ConnectorDaemon {
	/** Whether the login service runs the daemon with this pid. */
	isServiceProcess(pid: number): Promise<boolean>;
}

const DEFAULT_DAEMON: DaemonConnectorDaemon = {
	ensure: (agentDir) => ensureDaemonRunning(agentDir),
	probe: (agentDir) => probeDaemon(agentDir),
	waitForExit: (options) => waitForDaemonExit(options),
	isServiceProcess: (pid) => isDaemonServiceProcess(pid),
};

export interface DaemonConnectorOptions {
	readonly agentDir: string;
	/** The conversation the TUI opens first, and the working directory it runs in; else given to `start` later. */
	readonly startup?: { readonly target: ConversationOpenTarget; readonly cwd: string };
	/** What the TUI opens every conversation with: its environment, working directory, and CLI options. */
	readonly spawn: WorkerSpawnOptions;
	/**
	 * The store the TUI resolved (`--session-dir`, `VOLT_SESSION_DIR`, or the user settings'): where it looks for the
	 * stored conversations its moves lead to, else every project's, until a worker reports the store its project uses.
	 * The moves of a `--no-session` TUI never look there (`locate`).
	 */
	readonly sessionDir?: string;
	readonly daemon?: DaemonConnectorDaemon;
}

/** A conversation's open target, and its working directory as far as the connector knows. */
interface Located {
	readonly target: ConversationOpenTarget;
	/** Where it runs; when that is gone, where the user continues it: it opens there next (`ranIn`). */
	readonly cwd: string;
	/** The conversation's own working directory, where a lookup found it stored; none for one of a managed worktree. */
	readonly storedCwd?: string;
}

/** A conversation by id, where it opens. */
interface LocatedSession extends Located {
	readonly target: Extract<ConversationOpenTarget, { kind: "session" }>;
}

/** A refusal to attach to a daemon of another version (D7), with what to do about it. */
function versionSkewMessage(daemonVersion: string, workers: number): string {
	const busy = workers > 0 ? ` with ${workers} running conversation${workers === 1 ? "" : "s"}` : "";
	return (
		`The Volt daemon runs ${daemonVersion}${busy}; this terminal runs ${VERSION}. ` +
		`Run \`${getCliCommand()} daemon restart\` to restart it from this installation${workers > 0 ? " (it stops those conversations)" : ""}, then start ${getCliCommand()} again.`
	);
}

async function delay(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

export class DaemonConnector implements ConversationConnector {
	readonly runsInBackground = true;
	readonly reconnects = true;
	private readonly agentDir: string;
	private startup: Located | undefined;
	private readonly spawn: WorkerSpawnOptions;
	private sessionDir: string | undefined;
	/** The project trust decided before the startup conversation (`preflightProjectTrust`), which every open carries. */
	private projectTrust: ProjectTrustDecision | undefined;
	readonly daemon: DaemonConnectorDaemon;
	/** Who the TUI process is across its connections: its retried intents answer as they did. */
	private readonly clientKey = randomUUID();
	private control: DaemonClient | undefined;
	private connecting: Promise<DaemonClient> | undefined;
	/** Whether a control connection was ever made: a later one of another version refuses at once. */
	private connectedOnce = false;
	private restartedForVersion = false;
	/** When the daemon announced its shutdown, until the next connection. */
	private shutdownAt: number | undefined;
	/** The conversations opened, by id: the target that opens each where it ran, as a resume does, and its working directory. */
	private readonly targets = new Map<string, LocatedSession>();
	/** The conversation the client is on, as far as the connector knows: where it runs and is stored. */
	private current: Located | undefined;
	private workspaceName: string | undefined;
	/** Conversations whose archived checkout this control connection restored (and pins). */
	private restored = new Set<string>();
	private readonly transports = new Set<RpcTransport>();
	/** The opens in flight, the latest last: what their workers ask meanwhile, the latest one's client answers. */
	private readonly openings: ConnectorOpenOptions[] = [];
	/** The questions shown, until answered or no open waits for them. */
	private readonly questions = new Set<AbortController>();
	private readonly themeListeners = new Set<(themeName: string) => void>();
	private stopped = false;
	private disposing: Promise<void> | undefined;

	constructor(options: DaemonConnectorOptions) {
		this.agentDir = options.agentDir;
		this.startup = options.startup;
		this.spawn = options.spawn;
		this.sessionDir = options.sessionDir;
		this.daemon = options.daemon ?? DEFAULT_DAEMON;
		if (options.startup !== undefined) this.start(options.startup);
	}

	/** The conversation the TUI opens first, once resolved: the connector was made without one. */
	start(startup: Located): void {
		this.startup = startup;
		this.current = startup;
	}

	/**
	 * Without a `--session-dir`, have a worker decide the project trust of a
	 * conversation in `cwd` before the TUI looks up a stored one there, asking what it asks of the client
	 * of `options` (and how to register a sensitive directory no workspace
	 * holds). Resolves the store the TUI looks up stored conversations in,
	 * which its moves look in too; the decision goes with every later open.
	 */
	async preflightProjectTrust(cwd: string, options: ConnectorOpenOptions = {}): Promise<string> {
		this.openings.push(options);
		try {
			if (this.stopped) throw new ConversationUnavailableError("The TUI stopped");
			let workspaceRegistration: WorkspaceRegistration | undefined;
			for (;;) {
				const control = await this.connect(options);
				options.onStatus?.("Checking the project's trust");
				const response = await control.request({
					type: "project_trust_preflight",
					spawn: { ...this.spawn, cwd },
					clientKey: this.clientKey,
					...(workspaceRegistration === undefined ? {} : { workspaceRegistration }),
				});
				if (response.type === "project_trust_preflighted") {
					this.projectTrust = response.projectTrust;
					this.sessionDir = response.sessionDir;
					return response.sessionDir;
				}
				if (response.type === "error") throw new ConversationUnavailableError(response.message);
				if (response.type !== "workspace_confirmation_required" || workspaceRegistration !== undefined) {
					throw new Error(`The daemon answered ${response.type}`);
				}
				options.onStatus?.(undefined);
				const answer = await options.askWorkspaceRegistration?.(response.directory);
				if (answer === undefined) {
					throw new ConversationUnavailableError(
						`${response.directory} is not registered as a Volt workspace, so Volt cannot open a conversation there.`,
					);
				}
				workspaceRegistration = answer;
			}
		} finally {
			this.openings.splice(this.openings.indexOf(options), 1);
			if (this.openings.length === 0) this.endQuestions();
			options.onStatus?.(undefined);
		}
	}

	/**
	 * Open `target` in a worker: the startup conversation, or one by id. One
	 * the client lost its connection to, refused because its folder is gone, is
	 * opened once more for the daemon to ask the user where it goes on. A
	 * refusal that another try does not change rejects with
	 * `ConversationUnavailableError`.
	 */
	async open(target: ConnectorTarget, options: ConnectorOpenOptions = {}): Promise<OpenedConversation> {
		this.openings.push(options);
		try {
			if (this.stopped) throw new ConversationUnavailableError("The TUI stopped");
			let located = target.kind === "startup" ? this.startup : await this.locate(target);
			if (located === undefined) throw new Error("The TUI's startup conversation is not resolved");
			// Startup can itself be an explicit attachment to an existing session.
			const session =
				target.kind === "startup" ? this.spawn.session : sessionOptionsAfterStartup(this.spawn.session);
			let cause = target.kind === "session" && target.cause !== undefined ? this.openCause(target.cause) : undefined;
			/**
			 * Where the user continues a conversation whose own folder is gone: in the folder of the one the TUI is on, or,
			 * when that is the conversation to continue, where Volt was started.
			 */
			let here = this.current?.cwd ?? this.spawn.cwd;
			/** The conversation opened again although its folder is gone, as it opens once the user confirmed `here`. */
			let continuedHere: LocatedSession | undefined;
			let workspaceRegistration: WorkspaceRegistration | undefined;
			for (;;) {
				const openTarget = located.target;
				const control = await this.connect(options);
				if (target.kind === "session" && target.resume === true) await this.assertWorkspaceKept(control);
				await this.restoreCheckout(control, located);
				options.onStatus?.("Opening the conversation");
				try {
					const { opened, transport } = await openDaemonConversation(control, {
						target: openTarget,
						spawn: { ...this.spawnFor(located.cwd), cwd: here, session },
						clientKey: this.clientKey,
						...(workspaceRegistration === undefined ? {} : { workspaceRegistration }),
						...(cause === undefined ? {} : { cause }),
						...(this.projectTrust === undefined ? {} : { projectTrust: this.projectTrust }),
					});
					time(opened.spawned ? "daemon.conversationOpen(spawned)" : "daemon.conversationOpen(attached)");
					// Given up meanwhile, it is not where the client is: nothing of it is tracked.
					if (this.stopped || options.signal?.aborted) {
						await transport.close();
						throw new ConversationUnavailableError(
							this.stopped ? "The TUI stopped" : "The TUI went back to the conversation it left",
						);
					}
					this.opened(located, opened.sessionId, opened.sessionDir, opened.workspaceName, transport);
					const { storedCwd } = located;
					const confirmed = openTarget.kind === "session" ? openTarget.cwdOverride : undefined;
					// The user continues it, its own folder being gone. A startup names a folder only for such a one.
					const continued =
						target.kind === "startup"
							? confirmed !== undefined
							: cause?.reason === "resume" && storedCwd !== undefined && !existsSync(storedCwd);
					const continuesIn = confirmed ?? (continued ? here : undefined);
					return {
						transport,
						sessionId: opened.sessionId,
						workspaceName: opened.workspaceName,
						notices: openNotices(opened),
						...(storedCwd === undefined && !continued
							? {}
							: {
									runsIn: (cwd: string) => {
										// A TUI whose own folder is gone has none to continue in: it joins the conversation, in use or not.
										const canContinue = continuesIn !== undefined && existsSync(continuesIn);
										const gone = !existsSync(cwd);
										if (storedCwd !== undefined) {
											this.ranIn(opened.sessionId, storedCwd, gone && canContinue ? continuesIn : cwd);
										}
										// It stayed open elsewhere: it is in use.
										const elsewhere =
											gone || (confirmed !== undefined && !sameFilesystemLocation(cwd, confirmed));
										if (continued && canContinue && elsewhere) {
											options.onNotice?.(
												`This conversation still runs in ${cwd}: another terminal or phone shows it, or work runs in it. ` +
													"Once it has closed, it opens in the current folder.",
											);
										}
									},
								}),
					};
				} catch (error) {
					if (
						error instanceof DaemonConversationOpenError &&
						error.code === "invalid_cwd" &&
						target.kind === "session" &&
						target.resume === true
					) {
						if (cause === undefined) {
							const again = await this.locate({ kind: "session", sessionId: target.sessionId });
							if (again.storedCwd === undefined) throw error;
							const { cwdOverride: _gone, ...unconfirmed } = again.target;
							here = this.spawn.cwd;
							// The daemon asks for a `/resume` only.
							cause = { reason: "resume" };
							if (existsSync(again.storedCwd)) {
								located = { ...again, target: unconfirmed, cwd: again.storedCwd };
							} else {
								located = { ...again, target: unconfirmed, cwd: here };
								continuedHere = { ...located, target: { ...unconfirmed, cwdOverride: here } };
							}
							continue;
						}
						if (located.storedCwd !== undefined && !existsSync(located.storedCwd)) {
							// The user did not confirm it, or the folder Volt was started in is gone too.
							throw new ConversationUnavailableError(
								`The conversation's folder ${located.storedCwd} no longer exists. ` +
									`The conversation is kept: run \`${getProjectCliCommand()} -r\` in another folder to go on with it there.`,
								{ cause: error },
							);
						}
					}
					if (!(error instanceof WorkspaceConfirmationRequiredError) || workspaceRegistration !== undefined) {
						throw error;
					}
					options.onStatus?.(undefined);
					const answer = await options.askWorkspaceRegistration?.(error.directory);
					if (answer === undefined) {
						throw new ConversationUnavailableError(
							`${error.directory} is not registered as a Volt workspace, so Volt cannot open a conversation there.`,
							{ cause: error },
						);
					}
					workspaceRegistration = answer;
					// The daemon got to registering `here` after the user's Yes: it does not ask for that again.
					located = continuedHere ?? located;
				}
			}
		} catch (error) {
			if (error instanceof DaemonConversationOpenError && FINAL_OPEN_REFUSALS.has(error.code)) {
				const message =
					!this.spawn.persist && error.code === "session_not_found"
						? "This conversation was kept only in its worker's memory (--no-session), and that worker exited"
						: error.message;
				throw new ConversationUnavailableError(message, { cause: error });
			}
			throw error;
		} finally {
			this.openings.splice(this.openings.indexOf(options), 1);
			if (this.openings.length === 0) this.endQuestions();
			options.onStatus?.(undefined);
		}
	}

	/** The host ended the client's connection shutting down: whether the daemon announced its own shutdown, or is gone. */
	async hostRestarting(): Promise<boolean> {
		const announced = (): boolean => this.shutdownAt !== undefined || this.control?.connectionState !== "connected";
		const deadline = Date.now() + SHUTDOWN_ANNOUNCEMENT_WAIT_MS;
		while (!announced() && Date.now() < deadline) await delay(50);
		return announced();
	}

	/**
	 * Resolves once the daemon the TUI is connected to finished starting. It
	 * answers its TUIs and opens their conversations first, then brings its
	 * phone transport up: its status says `starting` until the transport is
	 * ready, or will not come up (no binding, a failed endpoint). The wait ends
	 * after 10 s whatever the daemon does, a transport still starting or a
	 * status left unanswered, and a daemon the connector cannot ask is not
	 * waited for.
	 */
	async started(options: { readonly onStatus?: (status: string | undefined) => void } = {}): Promise<void> {
		let waiting = false;
		let over = false;
		const transportStarted = async (): Promise<void> => {
			for (;;) {
				const control = this.control;
				if (over || this.stopped || control?.connectionState !== "connected") return;
				// A request has no timeout of its own: the wait's does for it.
				const status = await control.request({ type: "status" }).catch(() => undefined);
				if (over || status?.type !== "status_result" || status.remoteTransport?.state !== "starting") return;
				if (!waiting) options.onStatus?.("Starting the Volt daemon's phone transport");
				waiting = true;
				await delay(DAEMON_STARTED_POLL_MS);
			}
		};
		const gaveUp = Promise.withResolvers<void>();
		const timer = setTimeout(gaveUp.resolve, DAEMON_STARTED_WAIT_MS);
		timer.unref();
		try {
			await Promise.race([transportStarted(), gaveUp.promise]);
		} finally {
			over = true;
			clearTimeout(timer);
			if (waiting) options.onStatus?.(undefined);
		}
	}

	stopServing(): void {
		this.stopped = true;
	}

	/** Detach: the client's streams and the control connection close; the conversations keep running in their workers. */
	dispose(options: { beforeDispose?: () => void } = {}): Promise<void> {
		this.stopped = true;
		this.endQuestions();
		this.disposing ??= (async () => {
			options.beforeDispose?.();
			const transports = [...this.transports];
			this.transports.clear();
			await Promise.allSettled(transports.map((transport) => transport.close()));
			const control = this.control;
			this.control = undefined;
			await control?.close().catch(() => undefined);
		})();
		return this.disposing;
	}

	daemonWorkspaceName(): string | undefined {
		return this.workspaceName;
	}

	onThemeSnapshot(listener: (themeName: string) => void): () => void {
		this.themeListeners.add(listener);
		return () => {
			this.themeListeners.delete(listener);
		};
	}

	/**
	 * The spawn options of an open in `cwd`. `--approve`/`--no-approve` apply
	 * to the startup conversation's project only: the worker of a
	 * conversation in another project decides its trust itself.
	 */
	private spawnFor(cwd: string): WorkerSpawnOptions {
		const { trust, ...config } = this.spawn.config;
		if (trust === undefined) return this.spawn;
		const decided = this.startup === undefined ? undefined : projectTrustPath(this.agentDir, this.startup.cwd);
		if (decided !== undefined && projectTrustPath(this.agentDir, cwd) === decided) return this.spawn;
		return { ...this.spawn, config };
	}

	/**
	 * Why the client opens a conversation a session change of its own led it
	 * to: the change's reason, and the conversation it left with the session
	 * directory that holds it as far as the connector knows, which the daemon
	 * checks. A `--no-session` TUI names no conversation it left.
	 */
	private openCause(cause: SessionChangeCause): ConversationOpenCause {
		if (!this.spawn.persist) return { reason: cause.reason };
		const sessionDir = (this.targets.get(cause.previousSessionId) ?? this.current)?.target.sessionDir;
		return {
			reason: cause.reason,
			previous: { sessionId: cause.previousSessionId, ...(sessionDir === undefined ? {} : { sessionDir }) },
		};
	}

	/**
	 * Track the conversation the client is on now: where it runs, and the target that opens it again (a
	 * conversation the open created, in the store `sessionDir` the daemon reported, which the TUI's moves look in
	 * from then on, as after `preflightProjectTrust`).
	 */
	private opened(
		located: Located,
		sessionId: string,
		sessionDir: string | undefined,
		workspaceName: string,
		transport: RpcTransport,
	): void {
		this.workspaceName = workspaceName;
		this.transports.add(transport);
		transport.onClose?.(() => this.transports.delete(transport));
		this.current = located;
		const { target, cwd } = located;
		if (target.kind === "session") this.targets.set(sessionId, { ...located, target });
		else if (sessionDir !== undefined) {
			this.sessionDir = sessionDir;
			const created: LocatedSession = { target: { kind: "session", sessionId, sessionDir }, cwd };
			this.current = created;
			this.targets.set(sessionId, created);
		}
		// In memory: only its worker holds it.
		else if (!this.spawn.persist) this.targets.set(sessionId, { target: { kind: "session", sessionId }, cwd });
	}

	/**
	 * The host said where the conversation `sessionId` of the folder `storedCwd` runs, and `cwd` is remembered for it:
	 * that folder, or, when it is gone, the one the user continues the conversation in, if there is one (#1849). One
	 * that was open already, or that the host moved the client to itself, may run in a folder this connector never
	 * heard of. `cwd` is where the conversation goes on after a lost connection, by which its spawn options are chosen,
	 * and where the user continues the next conversation whose own folder is gone.
	 */
	private ranIn(sessionId: string, storedCwd: string, cwd: string): void {
		const known = this.targets.get(sessionId);
		if (known === undefined) return;
		const { cwdOverride: _opened, ...target } = known.target;
		const located: LocatedSession = sameFilesystemLocation(cwd, storedCwd)
			? { ...known, target, cwd: storedCwd }
			: { ...known, target: { ...target, cwdOverride: cwd }, cwd };
		this.targets.set(sessionId, located);
		if (this.current?.target.sessionId === sessionId) this.current = located;
	}

	/**
	 * Where a conversation opens: one the client lost its connection to in the
	 * folder remembered for it (`ranIn`), any other in its own working
	 * directory, as the store holding it says now (the one it opened from
	 * before, else the directory of the conversation the client was on first).
	 * When that is gone, in the one the user confirmed with this move, else in
	 * the one remembered. A session change of the
	 * user's own (`cause`) names no folder confirmed before, which would close
	 * the conversation where it runs now (#1849): without an answer the daemon
	 * joins it there, or asks the user to continue in the folder of the
	 * conversation the client is on. That folder is then the `cwd` its spawn
	 * options are chosen by, until its host says where it runs (`ranIn`). A
	 * conversation no store holds only its worker has, such as the one a
	 * `--no-session` TUI starts on; what that TUI resumes is stored.
	 */
	private async locate(moved: Extract<ConnectorTarget, { kind: "session" }>): Promise<LocatedSession> {
		const { sessionId, cwdOverride: confirmed } = moved;
		/** Whether the daemon settles where one whose folder is gone opens: the user moves there, and was not asked yet. */
		const unsettled = moved.cause !== undefined && confirmed === undefined;
		const known = this.targets.get(sessionId);
		if (known !== undefined && moved.resume === true) return known;
		const here = this.current ?? { target: { kind: "session", sessionId }, cwd: this.spawn.cwd };
		const currentDir = here.target.sessionDir;
		const found = await findSessionByExactId(
			sessionId,
			// A `--no-session` TUI's host finds what it resumes in the store of its conversation, else the default one.
			known?.target.sessionDir ?? (this.spawn.persist ? this.sessionDir : undefined),
			currentDir === undefined ? [] : [currentDir],
		).catch(() => undefined);
		if (found === undefined) {
			const hosted: LocatedSession = known ?? { target: { kind: "session", sessionId }, cwd: here.cwd };
			if (confirmed !== undefined) {
				return { ...hosted, target: { ...hosted.target, cwdOverride: confirmed }, cwd: confirmed };
			}
			if (!unsettled) return hosted;
			const { cwdOverride: _confirmedBefore, ...target } = hosted.target;
			return { ...hosted, target };
		}
		const managed = isPathUnderWorktreesRoot(this.agentDir, found.cwd);
		const gone = found.cwd !== "" && !managed && !existsSync(found.cwd);
		const cwdOverride = confirmed ?? (gone && !unsettled ? known?.target.cwdOverride : undefined);
		return {
			target: {
				kind: "session",
				sessionId,
				sessionDir: found.ref.sessionDirectory,
				...(cwdOverride === undefined ? {} : { cwdOverride }),
			},
			cwd: cwdOverride ?? (gone && unsettled ? here.cwd : found.cwd || here.cwd),
			...(found.cwd === "" || managed ? {} : { storedCwd: found.cwd }),
		};
	}

	/**
	 * A conversation the client lost its connection to reopens only while its
	 * workspace is still registered: when it was unregistered (which retired
	 * its worker), opening it again would register its directory anew, behind
	 * the user's back.
	 */
	private async assertWorkspaceKept(control: DaemonClient): Promise<void> {
		const name = this.workspaceName;
		if (name === undefined) return;
		const status = await control.request({ type: "status" });
		if (status.type !== "status_result" || status.workspaces.some((workspace) => workspace.name === name)) return;
		throw new ConversationUnavailableError(
			`The workspace ${name} was unregistered, so Volt does not reopen its conversation here. Start ${getProjectCliCommand()} again to open it anew.`,
		);
	}

	/**
	 * A stored conversation whose managed worktree checkout is gone (archived)
	 * runs nowhere else: the daemon restores it and pins it for as long as the
	 * control connection lasts.
	 */
	private async restoreCheckout(control: DaemonClient, located: Located): Promise<void> {
		const { target, cwd } = located;
		if (target.kind !== "session" || target.sessionDir === undefined || target.cwdOverride !== undefined) return;
		if (this.restored.has(target.sessionId)) return;
		if (!isPathUnderWorktreesRoot(this.agentDir, cwd)) return;
		// A checkout interrupted after `git worktree add --no-checkout` exists but isn't ready.
		const placements = await localWorktreePlacements(this.agentDir);
		if (existsSync(cwd) && !placements.place(cwd)?.worktree?.checkoutArchive) return;
		const info = await findSessionByExactId(target.sessionId, target.sessionDir).catch(() => undefined);
		if (!info?.cwd || !isPathUnderWorktreesRoot(this.agentDir, info.cwd)) return;
		if (existsSync(info.cwd) && !placements.place(info.cwd)?.worktree?.checkoutArchive) return;
		const response = await control.request({ type: "worktree_restore", path: info.cwd, sessionRef: info.ref });
		if (response.type !== "ok") {
			throw new ConversationUnavailableError(
				`${await unavailableWorktreeMessage(info.ref)} ${response.type === "error" ? response.message : response.type}`,
			);
		}
		this.restored.add(target.sessionId);
	}

	/** The control connection: the one there is, else a new one (starting the daemon when none runs). */
	private async connect(options: ConnectorOpenOptions): Promise<DaemonClient> {
		if (this.control?.connectionState === "connected") return this.control;
		this.connecting ??= this.dial(options).finally(() => {
			this.connecting = undefined;
		});
		return this.connecting;
	}

	private async dial(options: ConnectorOpenOptions): Promise<DaemonClient> {
		const previous = this.control;
		this.control = undefined;
		this.restored = new Set();
		await previous?.close().catch(() => undefined);
		const ensured = await this.reachDaemon(options);
		let client = await this.createClient(ensured);
		if (client.serverInfo?.version !== VERSION) client = await this.resolveVersionSkew(client, ensured, options);
		time("daemon.hello");
		this.control = client;
		this.connectedOnce = true;
		this.shutdownAt = undefined;
		return client;
	}

	/**
	 * A healthy daemon: the one running, or one started now. Within 10 s of
	 * the daemon's announced shutdown, only one another process (a restart)
	 * started. A start whose readiness is unconfirmed (the new daemon waits
	 * for the previous daemon's workers to exit, up to 75 s) is waited for.
	 */
	private async reachDaemon(options: ConnectorOpenOptions): Promise<DaemonProbeResult> {
		const restarting = this.shutdownAt !== undefined && Date.now() - this.shutdownAt < DAEMON_RESTART_GRACE_MS;
		if (restarting) {
			options.onStatus?.("Waiting for the Volt daemon to restart");
			const probe = await this.daemon.probe(this.agentDir);
			if (!probe.healthy) throw new Error(`The Volt daemon is ${probe.state}`);
			return probe;
		}
		options.onStatus?.("Starting the Volt daemon");
		const ensured = await this.daemon.ensure(this.agentDir);
		time("daemon.ensure");
		if (ensured.healthy) return ensured;
		if (ensured.state === "starting") {
			options.onStatus?.("Waiting for the Volt daemon (it waits for the previous daemon's conversations to stop)");
			const deadline = Date.now() + DAEMON_START_EXTRA_WAIT_MS;
			while (Date.now() < deadline) {
				await delay(DAEMON_START_POLL_MS);
				const probe = await this.daemon.probe(this.agentDir);
				if (probe.healthy) return probe;
			}
		}
		const logPath = getDaemonPaths(this.agentDir).logPath;
		if (ensured.state === "protocol-mismatch") {
			throw new ConversationUnavailableError(
				`The Volt daemon${ensured.version === undefined ? "" : ` (${ensured.version})`} speaks another control protocol (${ensured.protocolVersion ?? "unknown"}; this terminal speaks ${PROTOCOL_VERSION}). ` +
					`Run \`${getCliCommand()} daemon restart\` to restart it from this installation, then start ${getCliCommand()} again.`,
			);
		}
		if (ensured.state === "access-denied") {
			throw new ConversationUnavailableError(
				ensured.error ?? describeDaemonAccessDenied(ensured.pid, ensured.socketPath),
			);
		}
		if (ensured.state === "auth-failed") {
			throw new ConversationUnavailableError(
				`The Volt daemon rejected this terminal's credentials. Check the daemon log: ${logPath}`,
			);
		}
		if (ensured.invalidState !== undefined) {
			throw new ConversationUnavailableError(
				`${ensured.error ?? "The Volt daemon's state is invalid"}. Run \`${getCliCommand()} daemon regenerate-state\`, then start ${getCliCommand()} again.`,
			);
		}
		if (ensured.state === "not-running") {
			// The daemon reads what paired devices may do from the global settings, so it does not start without them.
			const settings = SettingsManager.create(this.agentDir, this.agentDir, { projectTrusted: false });
			const unread = settings.getLoadError("global");
			// Not final: a terminal that lost its daemon goes on once the file is repaired.
			if (unread !== null) {
				throw new Error(
					`The Volt daemon does not start while the global settings cannot be read. ${settingsJsonErrorText(unread)}`,
				);
			}
		}
		throw new Error(
			`The Volt daemon is not available (${ensured.error ?? ensured.state}). Check the daemon log: ${logPath}`,
		);
	}

	private async createClient(endpoint: { socketPath: string; authToken?: string }): Promise<DaemonClient> {
		const client: DaemonClient = createDaemonClient({
			socketPath: endpoint.socketPath,
			client: "tui",
			version: VERSION,
			...(endpoint.authToken === undefined ? {} : { authToken: endpoint.authToken }),
			reconnect: false,
			onEvent: (event) => this.onEvent(client, event),
			onConnectionStateChange: (state) => {
				if (state !== "gone") return;
				if (this.control === client) this.control = undefined;
				// What the daemon asked on it can no longer be answered.
				this.endQuestions();
			},
		});
		try {
			await client.connect();
		} catch (error) {
			await client.close().catch(() => undefined);
			throw error;
		}
		return client;
	}

	/**
	 * The daemon runs another Volt version (D7): workers always run the
	 * daemon's installation, so the TUI never attaches across versions. An
	 * idle daemon (no workers, no phones) that a terminal started
	 * is restarted in place from this installation, once, at startup. A busy
	 * one is left running, and one the login service runs is never replaced
	 * behind the service's back: the TUI refuses with what to run.
	 */
	private async resolveVersionSkew(
		client: DaemonClient,
		ensured: DaemonProbeResult,
		options: ConnectorOpenOptions,
	): Promise<DaemonClient> {
		const daemonVersion = client.serverInfo?.version ?? "an unknown version";
		const status = await client.request({ type: "status" }).catch(() => undefined);
		const refuse = async (message: string): Promise<never> => {
			await client.close().catch(() => undefined);
			throw new ConversationUnavailableError(message);
		};
		if (status?.type !== "status_result") return refuse(versionSkewMessage(daemonVersion, 0));
		const workers = status.workers.length;
		const idle = workers === 0 && status.phoneConnections === 0;
		if (!idle || this.connectedOnce || this.restartedForVersion)
			return refuse(versionSkewMessage(daemonVersion, workers));
		if (await this.daemon.isServiceProcess(status.pid)) {
			return refuse(
				`The Volt daemon runs ${daemonVersion} under the login service; this terminal runs ${VERSION}. ` +
					`Run \`${getCliCommand()} daemon install-service\` from this installation to point the service here, then start ${getCliCommand()} again.`,
			);
		}
		this.restartedForVersion = true;
		options.onStatus?.(`Restarting the Volt daemon (it runs ${daemonVersion}; this terminal runs ${VERSION})`);
		await client.request({ type: "shutdown" }).catch(() => undefined);
		await client.close().catch(() => undefined);
		const exited = await this.daemon.waitForExit({
			agentDir: this.agentDir,
			pid: status.pid,
			socketPath: ensured.socketPath,
		});
		if (exited !== "exited") {
			throw new ConversationUnavailableError(
				`The Volt daemon ${daemonVersion} did not stop for the restart. Run \`${getCliCommand()} daemon restart\`, then start ${getCliCommand()} again.`,
			);
		}
		const restarted = await this.reachDaemon(options);
		const next = await this.createClient(restarted);
		if (next.serverInfo?.version !== VERSION) {
			await next.close().catch(() => undefined);
			throw new ConversationUnavailableError(versionSkewMessage(next.serverInfo?.version ?? daemonVersion, 0));
		}
		return next;
	}

	/** Close the questions shown: nothing answers them now. */
	private endQuestions(): void {
		for (const question of [...this.questions]) question.abort();
		this.questions.clear();
	}

	/**
	 * A worker opening a conversation for this TUI asks it (P7-8b), or the
	 * daemon does before one opens (#1849): the
	 * client of the latest open in flight shows the question, and its answer
	 * goes back on the connection that asked. A worker asks one question at a
	 * time, so a new one closes any still shown (one it gave up on, such as a
	 * hook's that timed out). Without an open in flight, or a client that
	 * answers, it answers nothing.
	 */
	private async answerQuestion(
		control: DaemonClient,
		event: Extract<ControlEvent, { type: "conversation_host_request" }>,
	): Promise<void> {
		const options = this.openings.at(-1);
		const ask = options?.askHostRequest;
		let response: HostResponse | undefined;
		if (options !== undefined && ask !== undefined && !this.stopped) {
			this.endQuestions();
			const question = new AbortController();
			this.questions.add(question);
			options.onStatus?.(undefined);
			try {
				response = await ask(event.request, question.signal);
			} catch {
				response = undefined;
			} finally {
				this.questions.delete(question);
			}
			if (question.signal.aborted) response = undefined;
			else if (this.openings.includes(options)) options.onStatus?.("Opening the conversation");
		}
		await control
			.request({
				type: "conversation_host_response",
				requestId: event.requestId,
				...(response === undefined ? {} : { response }),
			})
			.catch(() => undefined);
	}

	private onEvent(control: DaemonClient, event: ControlEvent): void {
		if (event.type === "conversation_host_request") {
			void this.answerQuestion(control, event);
			return;
		}
		if (event.type === "daemon_shutdown") {
			this.shutdownAt = Date.now();
			return;
		}
		if (event.type === "theme_snapshot") {
			for (const listener of [...this.themeListeners]) {
				try {
					listener(event.themeName);
				} catch {
					// Listeners are observers.
				}
			}
		}
	}
}
