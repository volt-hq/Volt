/**
 * The TUI's resume command (Program Resume Protocol, OSC 7577): what a
 * terminal that restarts reruns to bring the TUI back on its conversation.
 * The TUI writes it through `TUI.setProgramResume`.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { ConversationInfo } from "@hansjm10/volt-protocol";
import { isInsideTerminalMultiplexer, type ProgramResume } from "@hansjm10/volt-tui";
import { CONFIG_DIR_NAME, getResumeLauncher } from "../../config.ts";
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

/**
 * The arguments that resume the conversation `info` describes in the
 * settings profile `profile` (`""`: none), when its log is stored: the
 * profile and a session directory that is not the default go in explicitly.
 */
export function resumeCommandArgs(info: ConversationInfo, profile: string | undefined): string[] | undefined {
	if (!info.persisted) return undefined;
	return [
		...getResumeLauncher(),
		...(profile ? ["--profile", profile] : []),
		...(info.defaultSessionDir ? [] : ["--session-dir", info.sessionDir]),
		"--session",
		info.id,
	];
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
	const argv = resumeCommandArgs(info, settings.profile);
	if (argv === undefined) return { type: "clear" };
	return { type: "report", resume: { argv, cwd: info.cwd, token } };
}
