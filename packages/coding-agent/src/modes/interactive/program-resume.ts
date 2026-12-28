/**
 * The TUI's resume command (Program Resume Protocol, OSC 7577): what a
 * terminal that restarts reruns to bring the TUI back on its conversation.
 * The TUI writes it through `TUI.setProgramResume`.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { ConversationInfo } from "@hansjm10/volt-protocol";
import { isInsideTerminalMultiplexer, type ProgramResume } from "@hansjm10/volt-tui";
import { APP_NAME, CONFIG_DIR_NAME } from "../../config.ts";
import { sameFilesystemLocation } from "../../core/host/session-summaries.ts";
import { sessionResumeFlag } from "../../core/session-resume.ts";
import { canonicalizePath, resolvePath } from "../../utils/paths.ts";

function samePath(left: string, right: string): boolean {
	const canonical = (path: string) => canonicalizePath(resolvePath(path));
	const [a, b] = [canonical(left), canonical(right)];
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * The terminal's `OSC7577_TOKEN` when the TUI may report its resume command:
 * not inside a multiplexer (the token may belong to another terminal, and a
 * relaunch would land outside it), and with the default agent dir. The agent
 * dir decides the session store, the daemon, and the settings, and no option
 * carries it, so a command reported under another one would resume against
 * the default.
 */
export function programResumeToken(
	token: string | undefined,
	env: NodeJS.ProcessEnv,
	agentDir: string,
): string | undefined {
	if (!token) return undefined;
	if (isInsideTerminalMultiplexer(env)) return undefined;
	if (!samePath(agentDir, join(homedir(), CONFIG_DIR_NAME, "agent"))) return undefined;
	return token;
}

/** The raw command and directory shared by the terminal's restore record and the quit hint. */
export function resumeCommandOf(info: ConversationInfo, profile: string | undefined) {
	if (!info.persisted) return undefined;
	const differentDirectory = !sameFilesystemLocation(process.cwd(), info.cwd);
	const flag = sessionResumeFlag(info.id);
	// Another project may select a different store. Pin it even on later local resumes with
	// --session-id, which would create a new conversation if the ID were missing there.
	const includeStore = !info.defaultSessionDir || differentDirectory || flag === "--session-id";
	const options = [
		...(profile ? ["--profile", profile] : []),
		...(includeStore ? ["--session-dir", info.sessionDir] : []),
	];
	return { argv: [APP_NAME, ...options, flag, info.id], options, cwd: info.cwd, differentDirectory };
}

/** What the TUI reports: nothing new yet, a clear, or the command. */
export type ProgramResumeUpdate =
	| { readonly type: "keep" }
	| { readonly type: "clear" }
	| { readonly type: "report"; readonly resume: ProgramResume };

/**
 * The resume command of the shown conversation, from the TUI's catalogs:
 * kept while either catalog is unread, cleared for a conversation that is
 * not stored, else run in the conversation's directory.
 */
export function programResumeOf(input: {
	readonly info: ConversationInfo | undefined;
	readonly settings: { readonly profile: string } | undefined;
	readonly token: string;
}): ProgramResumeUpdate {
	const { info, settings, token } = input;
	if (info === undefined || settings === undefined) return { type: "keep" };
	const command = resumeCommandOf(info, settings.profile);
	if (command === undefined) return { type: "clear" };
	return { type: "report", resume: { argv: command.argv, cwd: command.cwd, token } };
}
